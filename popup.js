// Popup script for YouTube Shorts Downloader

class PopupController {
  constructor() {
    this.channelInput = document.getElementById("channelUrl");
    this.startBtn = document.getElementById("startBtn");
    this.pauseBtn = document.getElementById("pauseBtn");
    this.resumeBtn = document.getElementById("resumeBtn");
    this.stopBtn = document.getElementById("stopBtn");
    this.statusIndicator = document.getElementById("statusIndicator");
    this.statusText = document.getElementById("statusText");
    this.progressContainer = document.getElementById("progressContainer");
    this.progressFill = document.getElementById("progressFill");
    this.progressCount = document.getElementById("progressCount");
    this.progressPercent = document.getElementById("progressPercent");
    this.shortsCount = document.getElementById("shortsCount");
    this.downloadedCount = document.getElementById("downloadedCount");
    this.failedCount = document.getElementById("failedCount");
    this.logContent = document.getElementById("logContent");
    this.clearLogBtn = document.getElementById("clearLog");

    // States: 'idle' | 'running' | 'paused'
    this.state = "idle";
    this.init();
  }

  init() {
    this.startBtn.addEventListener("click", () => this.startDownload());
    this.pauseBtn.addEventListener("click", () => this.pauseDownload());
    this.resumeBtn.addEventListener("click", () => this.resumeDownload());
    this.stopBtn.addEventListener("click", () => this.stopDownload());
    this.clearLogBtn.addEventListener("click", () => this.clearLog());

    // Listen for messages from background/content scripts
    chrome.runtime.onMessage.addListener((message) =>
      this.handleMessage(message),
    );

    // Restore state if any
    this.restoreState();
  }

  async restoreState() {
    const state = await chrome.storage.local.get([
      "downloadState",
      "stats",
      "logs",
    ]);
    if (state.downloadState === "running") {
      this.state = "running";
      this.updateButtons();
    } else if (state.downloadState === "paused") {
      this.state = "paused";
      this.updateButtons();
    }
    if (state.stats) {
      this.updateStats(state.stats);
      if (state.stats.total > 0) {
        this.updateProgress(
          (state.stats.downloaded || 0) + (state.stats.failed || 0),
          state.stats.total,
        );
      }
    }
    if (state.logs) {
      state.logs.forEach((log) =>
        this.addLogEntry(log.message, log.type, false),
      );
    }
  }

  validateChannelUrl(url) {
    const patterns = [
      /youtube\.com\/@[\w-]+/,
      /youtube\.com\/channel\/[\w-]+/,
      /youtube\.com\/c\/[\w-]+/,
      /youtube\.com\/user\/[\w-]+/,
    ];
    return patterns.some((pattern) => pattern.test(url));
  }

  async startDownload() {
    const channelUrl = this.channelInput.value.trim();

    if (!channelUrl) {
      this.addLogEntry("Please enter a channel URL", "error");
      return;
    }

    if (!this.validateChannelUrl(channelUrl)) {
      this.addLogEntry("Invalid YouTube channel URL", "error");
      return;
    }

    this.state = "running";
    this.updateButtons();
    this.setStatus("Starting...", "active");
    this.addLogEntry("Initializing download process...", "info");

    // Save state
    await chrome.storage.local.set({ downloadState: "running", channelUrl });

    // Convert to shorts URL
    let shortsUrl = channelUrl;
    if (!shortsUrl.includes("/shorts")) {
      if (shortsUrl.endsWith("/")) {
        shortsUrl = shortsUrl.slice(0, -1);
      }
      shortsUrl += "/shorts";
    }

    // Get current tab or create new one
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });

    if (tab.url.includes("youtube.com")) {
      await chrome.tabs.update(tab.id, { url: shortsUrl });
      this.addLogEntry("Navigating to shorts page...", "info");
    } else {
      await chrome.tabs.create({ url: shortsUrl });
      this.addLogEntry("Opening shorts page in new tab...", "info");
    }

    // Send message to content script (with delay for page load)
    setTimeout(() => {
      chrome.runtime.sendMessage({
        action: "startScraping",
        channelUrl: shortsUrl,
      });
    }, 3000);
  }

  async pauseDownload() {
    this.state = "paused";
    this.updateButtons();
    this.setStatus("Paused", "downloading");
    this.addLogEntry("⏸ Download paused by user", "warning");

    await chrome.storage.local.set({ downloadState: "paused" });
    chrome.runtime.sendMessage({ action: "pauseDownload" });
  }

  async resumeDownload() {
    this.state = "running";
    this.updateButtons();
    this.setStatus("Resuming...", "downloading");
    this.addLogEntry("▶ Resuming download...", "info");

    await chrome.storage.local.set({ downloadState: "running" });
    chrome.runtime.sendMessage({ action: "resumeDownload" });
  }

  async stopDownload() {
    this.addLogEntry("⏹ Download stopped — resetting...", "error");

    await chrome.storage.local.set({ downloadState: "idle" });
    chrome.runtime.sendMessage({ action: "stopDownload" });

    // Full reset
    this.resetUI();
  }

  resetUI() {
    this.state = "idle";
    this.updateButtons();
    this.setStatus("Ready", "");

    // Clear channel input
    this.channelInput.value = "";

    // Reset stats
    this.shortsCount.textContent = "-";
    this.downloadedCount.textContent = "0";
    this.failedCount.textContent = "0";

    // Reset progress
    this.progressContainer.classList.remove("visible");
    this.progressFill.style.width = "0%";
    this.progressCount.textContent = "0 / 0";
    this.progressPercent.textContent = "0%";

    // Clear logs
    this.logContent.innerHTML = "";
    chrome.storage.local.set({ logs: [], stats: null });
  }

  handleMessage(message) {
    switch (message.type) {
      case "status":
        this.setStatus(message.text, message.status);
        break;
      case "log":
        this.addLogEntry(message.text, message.level);
        break;
      case "progress":
        this.updateProgress(message.current, message.total);
        break;
      case "stats":
        this.updateStats(message.stats);
        break;
      case "complete":
        this.onComplete(message.stats);
        break;
      case "paused":
        // Background confirms pause
        this.state = "paused";
        this.updateButtons();
        this.setStatus("Paused (waiting for current batch)", "downloading");
        break;
      case "error":
        this.addLogEntry(message.text, "error");
        this.setStatus("Error occurred", "error");
        break;
    }
  }

  setStatus(text, status) {
    this.statusText.textContent = text;
    this.statusIndicator.className = "status-indicator";
    if (status) {
      this.statusIndicator.classList.add(status);
    }
  }

  updateButtons() {
    // Start: visible only when idle
    this.startBtn.style.display = this.state === "idle" ? "" : "none";

    // Pause: visible only when running
    this.pauseBtn.style.display = this.state === "running" ? "" : "none";

    // Resume: visible only when paused
    this.resumeBtn.style.display = this.state === "paused" ? "" : "none";

    // Stop: enabled when running or paused
    this.stopBtn.disabled = this.state === "idle";

    // Channel input: editable only when idle
    this.channelInput.disabled = this.state !== "idle";
  }

  updateProgress(current, total) {
    this.progressContainer.classList.add("visible");
    const percent = total > 0 ? Math.round((current / total) * 100) : 0;
    this.progressFill.style.width = `${percent}%`;
    this.progressCount.textContent = `${current} / ${total}`;
    this.progressPercent.textContent = `${percent}%`;
  }

  updateStats(stats) {
    if (stats.total !== undefined) {
      this.shortsCount.textContent = stats.total;
    }
    if (stats.downloaded !== undefined) {
      this.downloadedCount.textContent = stats.downloaded;
    }
    if (stats.failed !== undefined) {
      this.failedCount.textContent = stats.failed;
    }
  }

  onComplete(stats) {
    this.addLogEntry(
      `✅ All done! Downloaded ${stats.downloaded}/${stats.total} shorts`,
      "success",
    );

    // Auto-reset after 5 seconds so user can see the final stats briefly
    this.setStatus("Complete! Resetting in 5s...", "active");
    setTimeout(() => {
      this.resetUI();
      this.addLogEntry("Auto-reset complete. Ready for next download.", "info");
    }, 5000);
  }

  addLogEntry(message, type = "info", save = true) {
    const entry = document.createElement("div");
    entry.className = `log-entry ${type}`;

    const time = new Date().toLocaleTimeString("en-US", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    entry.innerHTML = `<span class="time">${time}</span>${message}`;
    this.logContent.appendChild(entry);
    this.logContent.scrollTop = this.logContent.scrollHeight;

    if (save) {
      this.saveLog({ message, type, time });
    }
  }

  async saveLog(log) {
    const { logs = [] } = await chrome.storage.local.get("logs");
    logs.push(log);
    // Keep only last 50 logs
    if (logs.length > 50) {
      logs.shift();
    }
    await chrome.storage.local.set({ logs });
  }

  async clearLog() {
    this.logContent.innerHTML = "";
    await chrome.storage.local.set({ logs: [] });
  }
}

// Initialize popup
document.addEventListener("DOMContentLoaded", () => {
  new PopupController();
});
