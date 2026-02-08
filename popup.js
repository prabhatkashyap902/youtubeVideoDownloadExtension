// Popup script for YouTube Shorts Downloader

class PopupController {
  constructor() {
    this.channelInput = document.getElementById("channelUrl");
    this.startBtn = document.getElementById("startBtn");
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

    this.isRunning = false;
    this.init();
  }

  init() {
    this.startBtn.addEventListener("click", () => this.startDownload());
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
      "isRunning",
      "stats",
      "logs",
    ]);
    if (state.isRunning) {
      this.isRunning = true;
      this.updateButtons();
    }
    if (state.stats) {
      this.updateStats(state.stats);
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

    this.isRunning = true;
    this.updateButtons();
    this.setStatus("Starting...", "active");
    this.addLogEntry("Initializing download process...", "info");

    // Save state
    await chrome.storage.local.set({ isRunning: true, channelUrl });

    // Convert to shorts URL
    let shortsUrl = channelUrl;
    if (!shortsUrl.includes("/shorts")) {
      // Normalize the URL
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
      // Navigate current tab
      await chrome.tabs.update(tab.id, { url: shortsUrl });
      this.addLogEntry("Navigating to shorts page...", "info");
    } else {
      // Create new tab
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

  async stopDownload() {
    this.isRunning = false;
    this.updateButtons();
    this.setStatus("Stopped", "error");
    this.addLogEntry("Download stopped by user", "error");

    await chrome.storage.local.set({ isRunning: false });

    chrome.runtime.sendMessage({ action: "stopDownload" });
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
    this.startBtn.disabled = this.isRunning;
    this.stopBtn.disabled = !this.isRunning;
    this.channelInput.disabled = this.isRunning;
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
    this.isRunning = false;
    this.updateButtons();
    this.setStatus("Complete!", "active");
    this.addLogEntry(
      `✅ Downloaded ${stats.downloaded}/${stats.total} shorts`,
      "success",
    );
    chrome.storage.local.set({ isRunning: false });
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
