// Background service worker for YouTube Shorts Downloader

class DownloadManager {
  constructor() {
    this.queue = [];
    this.isDownloading = false;
    this.currentIndex = 0;
    this.stats = {
      total: 0,
      downloaded: 0,
      failed: 0,
    };
    this.channelName = "";
    this.shouldStop = false;
    this.isPaused = false;
    this.resumeResolve = null; // callback to resolve when resumed
  }

  async processQueue(shorts, channelName = "unknown") {
    this.queue = shorts;
    this.channelName = this.sanitizeFilename(channelName);
    this.stats = {
      total: shorts.length,
      downloaded: 0,
      failed: 0,
    };
    this.isDownloading = true;
    this.shouldStop = false;

    const BATCH_SIZE = 10;
    const totalBatches = Math.ceil(shorts.length / BATCH_SIZE);

    await chrome.storage.local.set({
      downloadState: "running",
      stats: this.stats,
    });

    this.sendToPopup({
      type: "status",
      text: `Starting download (${BATCH_SIZE} per batch, ${totalBatches} batches)...`,
      status: "downloading",
    });

    // Process in batches of BATCH_SIZE
    for (let batchNum = 0; batchNum < totalBatches; batchNum++) {
      if (this.shouldStop) break;

      await this.waitWhilePaused();
      if (this.shouldStop) break;

      const start = batchNum * BATCH_SIZE;
      const end = Math.min(start + BATCH_SIZE, shorts.length);
      const batch = shorts.slice(start, end);

      this.sendToPopup({
        type: "log",
        text: `📦 Batch ${batchNum + 1}/${totalBatches}: downloading ${batch.length} videos...`,
        level: "info",
      });

      // Fire all downloads in this batch in parallel
      const batchPromises = batch.map((short, i) => {
        const globalIndex = start + i;
        return this.downloadShortAndWait(short, globalIndex);
      });

      // Wait for ALL downloads in this batch to complete (or fail/timeout)
      const results = await Promise.allSettled(batchPromises);

      // Count results for this batch
      let batchSuccess = 0;
      let batchFailed = 0;
      results.forEach((result, i) => {
        const globalIndex = start + i;
        const videoName = `video_${String(globalIndex + 1).padStart(3, "0")}.mp4`;
        if (result.status === "fulfilled") {
          this.stats.downloaded++;
          batchSuccess++;
          this.sendToPopup({
            type: "log",
            text: `✓ Downloaded: ${videoName}`,
            level: "success",
          });
        } else {
          this.stats.failed++;
          batchFailed++;
          this.sendToPopup({
            type: "log",
            text: `✗ Failed: ${videoName} — ${result.reason?.message || "Unknown error"}`,
            level: "error",
          });
        }
      });

      await chrome.storage.local.set({ stats: this.stats });
      this.sendToPopup({ type: "stats", stats: this.stats });
      this.sendToPopup({
        type: "progress",
        current: this.stats.downloaded + this.stats.failed,
        total: this.stats.total,
      });

      this.sendToPopup({
        type: "log",
        text: `📦 Batch ${batchNum + 1}/${totalBatches} done: ${batchSuccess} ✓ / ${batchFailed} ✗`,
        level: batchFailed === 0 ? "success" : "warning",
      });

      // Delay between batches
      if (batchNum < totalBatches - 1 && !this.shouldStop) {
        this.sendToPopup({
          type: "log",
          text: `⏳ Waiting 3s before next batch...`,
          level: "info",
        });
        await this.delay(3000);

        await this.waitWhilePaused();
      }
    }

    this.isDownloading = false;

    if (!this.shouldStop) {
      this.sendToPopup({
        type: "complete",
        stats: this.stats,
      });
      this.sendToPopup({
        type: "status",
        text: `Complete: ${this.stats.downloaded} downloaded, ${this.stats.failed} failed`,
        status: "active",
      });
    }

    await chrome.storage.local.set({ downloadState: "idle" });
  }

  async downloadShortAndWait(short, index) {
    const downloadUrl = await this.getDownloadUrl(short.url);

    if (!downloadUrl) {
      throw new Error("Could not get download URL");
    }

    const number = String(index + 1).padStart(3, "0");
    const filename = `youtube_download/video_${number}.mp4`;

    // Step 1: Start Chrome download
    const downloadId = await new Promise((resolve, reject) => {
      chrome.downloads.download(
        {
          url: downloadUrl,
          filename: filename,
          saveAs: false,
          conflictAction: "overwrite",
        },
        (id) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (id) {
            resolve(id);
          } else {
            reject(new Error("Download failed to start"));
          }
        },
      );
    });

    // Step 2: Wait for Chrome to report download as complete
    await this.waitForDownloadComplete(downloadId, 60000);
  }

  /**
   * Wait for Chrome download state to become 'complete'.
   * Uses both chrome.downloads.onChanged event listener AND 1-second active polling
   * to guarantee immediate completion detection without hanging.
   */
  waitForDownloadComplete(downloadId, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      let settled = false;

      const checkState = () => {
        if (settled) return;
        chrome.downloads.search({ id: downloadId }, (results) => {
          if (settled || !results || results.length === 0) return;
          const item = results[0];

          if (item.state === "complete") {
            cleanup();
            resolve();
          } else if (item.state === "interrupted") {
            cleanup();
            reject(
              new Error(
                `Download interrupted: ${item.error || "unknown reason"}`,
              ),
            );
          } else if (item.paused) {
            chrome.downloads.resume(downloadId);
          }
        });
      };

      const onChanged = (delta) => {
        if (delta.id !== downloadId) return;
        checkState();
      };

      const cleanup = () => {
        if (settled) return;
        settled = true;
        chrome.downloads.onChanged.removeListener(onChanged);
        clearInterval(pollInterval);
        clearTimeout(timer);
      };

      const timer = setTimeout(() => {
        cleanup();
        chrome.downloads.cancel(downloadId, () => {});
        reject(new Error("Download timed out (60s)"));
      }, timeoutMs);

      const pollInterval = setInterval(checkState, 1000);
      chrome.downloads.onChanged.addListener(onChanged);

      // Initial check
      checkState();
    });
  }

  async getDownloadUrl(videoUrl) {
    // Strategy 1: Loader.to API (Primary - Native 1080p HD)
    try {
      this.sendToPopup({
        type: "log",
        text: "Using Loader.to (1080p HD)...",
        level: "info",
      });
      const url = await this.tryLoaderTo(videoUrl, "1080");
      if (url) return url;
    } catch (error) {
      console.warn("Loader.to HD failed:", error.message);
    }

    // Strategy 2: Cobalt API (1080p HD Fallback)
    try {
      return await this.tryCobalt(videoUrl);
    } catch (e) {
      // Fall through
    }

    // Strategy 3: Piped & Invidious Fallback Streams
    try {
      this.sendToPopup({
        type: "log",
        text: "Trying Piped/Invidious fallback...",
        level: "warning",
      });
      return await this.getFallbackDownloadUrl(videoUrl);
    } catch (error) {
      console.error("All services failed:", error);
      throw new Error("All download services failed for this video");
    }
  }

  async tryCobalt(videoUrl) {
    const match = videoUrl.match(/\/shorts\/([\w-]+)/);
    if (!match) throw new Error("Invalid Shorts URL");
    const videoId = match[1];
    const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const instances = [
      "https://api.cobalt.tools",
      "https://coapi.kelig.me",
      "https://cobalt.june07.com",
      "https://cobalt.adryd.com"
    ];

    for (const instance of instances) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(`${instance}/`, {
          method: "POST",
          headers: {
            "Accept": "application/json",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            url: cleanUrl,
            videoQuality: "1080",
            vQuality: "1080"
          }),
          signal: controller.signal
        });
        clearTimeout(timer);
        if (res.ok) {
          const data = await res.json();
          if (data.url && (data.status === "redirect" || data.status === "stream" || data.status === "picker")) {
            this.sendToPopup({
              type: "log",
              text: "Got download link from Cobalt API (1080p HD) ✓",
              level: "success",
            });
            return data.url;
          }
        }
      } catch (e) {
        clearTimeout(timer);
      }
    }
    throw new Error("Cobalt API unavailable");
  }

  async tryLoaderTo(videoUrl, format = "1080") {
    const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];
    const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const startUrl = `https://loader.to/ajax/download.php?format=${format}&url=${encodeURIComponent(cleanUrl)}`;

    const controller = new AbortController();
    const startTimer = setTimeout(() => controller.abort(), 10000);
    let startRes;
    try {
      startRes = await fetch(startUrl, { signal: controller.signal });
      clearTimeout(startTimer);
    } catch (e) {
      clearTimeout(startTimer);
      throw new Error("Loader.to start request failed");
    }

    if (!startRes.ok) throw new Error("Loader.to start failed");

    const startData = await startRes.json();
    if (!startData.success || !startData.id)
      throw new Error("Loader.to invalid response");

    const jobId = startData.id;
    let attempts = 0;
    let lastProgressText = "";

    while (attempts < 40) {
      await this.delay(1500);

      const progressUrl = `https://loader.to/ajax/progress.php?id=${jobId}`;
      const progController = new AbortController();
      const progTimer = setTimeout(() => progController.abort(), 8000);

      try {
        const progressRes = await fetch(progressUrl, { signal: progController.signal });
        clearTimeout(progTimer);

        if (progressRes.ok) {
          const progressData = await progressRes.json();

          if (progressData.download_url) {
            return progressData.download_url;
          }

          if (progressData.text === "Error" || progressData.text === "failed" || progressData.error) {
            throw new Error(`Loader.to conversion error: ${progressData.text || progressData.error}`);
          }

          let pct = progressData.progress || 0;
          if (pct > 100) pct = Math.round(pct / 10);
          const progMsg = `Loader.to: ${progressData.text || "Converting"} (${pct}%)`;

          if (progMsg !== lastProgressText) {
            lastProgressText = progMsg;
            this.sendToPopup({
              type: "log",
              text: progMsg,
              level: "info",
            });
          }
        }
      } catch (fetchErr) {
        clearTimeout(progTimer);
        if (fetchErr.message && fetchErr.message.includes("conversion error")) {
          throw fetchErr;
        }
      }

      attempts++;
    }

    throw new Error("Loader.to timed out");
  }

  async getFallbackDownloadUrl(videoUrl) {
    // Attempt 1: Piped API (Very reliable for streams)
    try {
      this.sendToPopup({
        type: "log",
        text: "Trying Piped API...",
        level: "info",
      });
      const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];

      const pipedInstances = [
        "https://pipedapi.kavin.rocks",
        "https://pipedapi.tokhmi.xyz",
        "https://pipedapi.moomoo.me",
        "https://pipedapi.syncpundit.io",
        "https://api-piped.mha.fi",
      ];

      // Shuffle instances
      const shuffled = pipedInstances.sort(() => 0.5 - Math.random());

      for (const instance of shuffled) {
        try {
          const response = await fetch(`${instance}/streams/${videoId}`);
          if (response.ok) {
            const data = await response.json();

            // Find best progressive stream (video + audio)
            // Shorts are usually available as 720p/1080p mp4s
            const progressiveStreams = data.videoStreams.filter(
              (s) => !s.videoOnly && !s.audioOnly && s.mimeType.includes("mp4"),
            );

            if (progressiveStreams.length > 0) {
              // Sort by quality (height) desc
              progressiveStreams.sort((a, b) => {
                const hA = parseInt(a.quality.replace("p", "")) || 0;
                const hB = parseInt(b.quality.replace("p", "")) || 0;
                return hB - hA;
              });

              const bestStream = progressiveStreams[0];
              this.sendToPopup({
                type: "log",
                text: `Got ${bestStream.quality} stream from Piped`,
                level: "success",
              });
              return bestStream.url;
            }
          }
        } catch (e) {
          console.warn(`Piped instance ${instance} failed`, e);
          continue;
        }
      }
    } catch (e) {
      console.warn("Piped fallback failed", e);
    }

    // Attempt 2: Invidious API (secondary fallback)
    try {
      this.sendToPopup({
        type: "log",
        text: "Trying Invidious API...",
        level: "info",
      });
      const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];
      const invidiousInstances = [
        "https://inv.tux.pizza",
        "https://invidious.jing.rocks",
        "https://vid.puffyan.us",
      ];

      for (const instance of invidiousInstances) {
        try {
          const response = await fetch(`${instance}/api/v1/videos/${videoId}`);
          if (response.ok) {
            const data = await response.json();
            // Get highest quality format
            const format = data.formatStreams
              .filter((f) => f.container === "mp4")
              .sort((a, b) => parseInt(b.height) - parseInt(a.height))[0];

            if (format) {
              this.sendToPopup({
                type: "log",
                text: `Got link from Invidious`,
                level: "success",
              });
              return format.url;
            }
          }
        } catch (e) {
          continue;
        }
      }
    } catch (e) {
      // Ignore
    }

    throw new Error(
      "Fallback failed. Please try again later or check your internet connection.",
    );
  }

  sanitizeFilename(name) {
    return name
      .replace(/[<>:"/\\|?*]/g, "")
      .replace(/\s+/g, "_")
      .substring(0, 50);
  }

  stop() {
    this.shouldStop = true;
    this.isPaused = false;
    this.isDownloading = false;
    // If waiting in a pause, release it so the loop can exit
    if (this.resumeResolve) {
      this.resumeResolve();
      this.resumeResolve = null;
    }
  }

  pause() {
    this.isPaused = true;
    this.sendToPopup({
      type: "log",
      text: "⏸ Pause requested — will pause after current batch finishes...",
      level: "warning",
    });
  }

  resume() {
    this.isPaused = false;
    // Release the pause wait
    if (this.resumeResolve) {
      this.resumeResolve();
      this.resumeResolve = null;
    }
    this.sendToPopup({
      type: "log",
      text: "▶ Resumed! Starting next batch...",
      level: "success",
    });
    this.sendToPopup({
      type: "status",
      text: "Downloading...",
      status: "downloading",
    });
  }

  /**
   * If isPaused is true, this returns a Promise that only resolves
   * when resume() or stop() is called.
   */
  waitWhilePaused() {
    if (!this.isPaused) return Promise.resolve();

    this.sendToPopup({
      type: "paused",
    });
    this.sendToPopup({
      type: "status",
      text: "Paused — click Resume to continue",
      status: "downloading",
    });

    return new Promise((resolve) => {
      this.resumeResolve = resolve;
    });
  }

  delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  sendToPopup(message) {
    chrome.runtime.sendMessage(message).catch(() => {
      // Popup might be closed, that's OK
    });
  }
}

// Initialize download manager
const downloadManager = new DownloadManager();

// Listen for messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.action) {
    case "startScraping":
      // Forward to content script
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          chrome.tabs
            .sendMessage(tabs[0].id, { action: "startScanning" })
            .catch((err) => console.log("Content script not ready yet"));
        }
      });
      break;

    case "downloadShorts":
      // Extract channel name from URL or use default
      chrome.storage.local.get(["channelUrl"], (result) => {
        let channelName = "channel";
        if (result.channelUrl) {
          const match = result.channelUrl.match(/@([\w-]+)/);
          if (match) {
            channelName = match[1];
          }
        }
        downloadManager.processQueue(message.shorts, channelName);
      });
      break;

    case "pauseDownload":
      downloadManager.pause();
      break;

    case "resumeDownload":
      downloadManager.resume();
      break;

    case "stopDownload":
      downloadManager.stop();
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          chrome.tabs.sendMessage(tabs[0].id, { action: "stopScanning" });
        }
      });
      break;
  }

  sendResponse({ received: true });
  return true;
});

// Handle extension install/update
chrome.runtime.onInstalled.addListener(() => {
  console.log("YouTube Shorts Downloader installed");
  chrome.storage.local.set({
    downloadState: "idle",
    logs: [],
    stats: { total: 0, downloaded: 0, failed: 0 },
  });

  // Allow side panel to open when clicking the extension icon
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.error('Failed to set panel behavior:', error));
});
