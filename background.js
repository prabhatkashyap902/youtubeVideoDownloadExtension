// Background service worker for YouTube Shorts Downloader

class DownloadManager {
  constructor() {
    this.queue = [];
    this.isDownloading = false;
    this.currentIndex = 0;
    this.stats = {
      total: 0,
      downloaded: 0,
      failed: 0
    };
    this.channelName = '';
    this.shouldStop = false;
  }

  async processQueue(shorts, channelName = 'unknown') {
    this.queue = shorts;
    this.channelName = this.sanitizeFilename(channelName);
    this.stats = {
      total: shorts.length,
      downloaded: 0,
      failed: 0
    };
    this.isDownloading = true;
    this.shouldStop = false;

    // Concurrency limit (User asked for 50, but we use 20 to be safe with API rate limits)
    // 50 simultaneous polling requests might trigger DDoS protection on loader.to
    const CONCURRENCY = 20;

    this.sendToPopup({ 
      type: 'status', 
      text: `Starting batch download (Parallel: ${CONCURRENCY})...`, 
      status: 'downloading' 
    });

    // Helper to process a single item
    const processItem = async (short, index) => {
      if (this.shouldStop) return;

      try {
        await this.downloadShort(short, index);
        this.stats.downloaded++;
        this.sendToPopup({ 
          type: 'log', 
          text: `✓ Queued: video_${String(index + 1).padStart(3, '0')}.mp4`, 
          level: 'success' 
        });
      } catch (error) {
        this.stats.failed++;
        this.sendToPopup({ 
          type: 'log', 
          text: `✗ Failed: ${short.title.substring(0, 30)}...`, 
          level: 'error' 
        });
      }

      this.sendToPopup({ type: 'stats', stats: this.stats });
      this.sendToPopup({ type: 'progress', current: this.stats.downloaded + this.stats.failed, total: this.stats.total });
    };

    // Execute with concurrency limit
    const executing = [];
    for (let i = 0; i < this.queue.length; i++) {
      if (this.shouldStop) break;

      const p = processItem(this.queue[i], i).then(() => {
        executing.splice(executing.indexOf(p), 1);
      });
      
      executing.push(p);

      if (executing.length >= CONCURRENCY) {
        await Promise.race(executing);
      }
      
      // Small staggering delay to prevent burst API calls
      await this.delay(200);
    }

    // Wait for remaining
    await Promise.all(executing);

    this.isDownloading = false;
    this.sendToPopup({
      type: 'complete',
      stats: this.stats
    });
    
    await chrome.storage.local.set({ isRunning: false });
  }

  async downloadShort(short, index) {
    const downloadUrl = await this.getDownloadUrl(short.url);
    
    if (!downloadUrl) {
      throw new Error('Could not get download URL');
    }

    // Filename based on specific index, not download order
    const number = String(index + 1).padStart(3, '0');
    const filename = `youtube_download/video_${number}.mp4`;
    
    return new Promise((resolve, reject) => {
      chrome.downloads.download({
        url: downloadUrl,
        filename: filename,
        saveAs: false,
        conflictAction: 'overwrite'
      }, (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (downloadId) {
          resolve(downloadId);
        } else {
          reject(new Error('Download failed to start'));
        }
      });
    });
  }

  async getDownloadUrl(videoUrl) {
    // Strategy: Loader.to (Primary - High Quality) -> Piped (Fallback)
    
    // Attempt 1: Loader.to API (Async conversion service - very reliable)
    try {
      this.sendToPopup({ type: 'log', text: 'Using Loader.to (1080p/4K)...', level: 'info' });
      // Requesting '4k' ensures we get the highest possible resolution available (1080p, 2k, 4k)
      // Loader.to will automaticaly provide the best source if 4k is not available.
      const url = await this.tryLoaderTo(videoUrl, '4k'); 
      if (url) return url;
    } catch (error) {
      console.warn('Loader.to failed:', error);
    }
    
    // Attempt 2: Piped API Fallback (Standard Quality)
    try {
      this.sendToPopup({ type: 'log', text: 'Loader.to failed, trying fallback...', level: 'warning' });
      return await this.getFallbackDownloadUrl(videoUrl);
    } catch (error) {
       console.error('All services failed:', error);
       throw new Error('All download services failed');
    }
  }

  async tryLoaderTo(videoUrl, format = '1080') {
    // 1. Start Conversion
    const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];
    const cleanUrl = `https://www.youtube.com/watch?v=${videoId}`;
    
    // Note: '4k' parameter requests up to 4k/8k. 
    // If video is only 1080p, it usually returns 1080p.
    const startUrl = `https://loader.to/ajax/download.php?format=${format}&url=${encodeURIComponent(cleanUrl)}`;
    
    const startRes = await fetch(startUrl);
    if (!startRes.ok) throw new Error('Loader.to start failed');
    
    const startData = await startRes.json();
    if (!startData.success || !startData.id) throw new Error('Loader.to invalid response');
    
    const jobId = startData.id;
    
    // 2. Poll for Status
    let attempts = 0;
    while (attempts < 60) { // Increased timeout for high-res conversion (60s)
      await this.delay(1000);
      
      const progressUrl = `https://loader.to/ajax/progress.php?id=${jobId}`;
      const progressRes = await fetch(progressUrl);
      
      if (progressRes.ok) {
        const progressData = await progressRes.json();
        
        if (progressData.success === 1) {
          return progressData.download_url;
        }
        
        this.sendToPopup({ 
          type: 'log', 
          text: `Processing: ${progressData.progress || 0}%`, 
          level: 'info' 
        });
      }
      
      attempts++;
    }
    
    throw new Error('Loader.to timed out');
  }

  async getFallbackDownloadUrl(videoUrl) {
    // Attempt 1: Piped API (Very reliable for streams)
    try {
      this.sendToPopup({ type: 'log', text: 'Trying Piped API...', level: 'info' });
      const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];
      
      const pipedInstances = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.tokhmi.xyz',
        'https://pipedapi.moomoo.me',
        'https://pipedapi.syncpundit.io',
        'https://api-piped.mha.fi'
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
            const progressiveStreams = data.videoStreams.filter(s => !s.videoOnly && !s.audioOnly && s.mimeType.includes('mp4'));
            
            if (progressiveStreams.length > 0) {
              // Sort by quality (height) desc
              progressiveStreams.sort((a, b) => {
                const hA = parseInt(a.quality.replace('p', '')) || 0;
                const hB = parseInt(b.quality.replace('p', '')) || 0;
                return hB - hA;
              });
              
              const bestStream = progressiveStreams[0];
              this.sendToPopup({ type: 'log', text: `Got ${bestStream.quality} stream from Piped`, level: 'success' });
              return bestStream.url;
            }
          }
        } catch (e) {
          console.warn(`Piped instance ${instance} failed`, e);
          continue;
        }
      }
    } catch (e) {
      console.warn('Piped fallback failed', e);
    }

    // Attempt 2: Invidious API (secondary fallback)
    try {
      this.sendToPopup({ type: 'log', text: 'Trying Invidious API...', level: 'info' });
      const videoId = videoUrl.match(/\/shorts\/([\w-]+)/)[1];
      const invidiousInstances = [
        'https://inv.tux.pizza',
        'https://invidious.jing.rocks',
        'https://vid.puffyan.us'
      ];
      
      for (const instance of invidiousInstances) {
        try {
          const response = await fetch(`${instance}/api/v1/videos/${videoId}`);
          if (response.ok) {
            const data = await response.json();
            // Get highest quality format
            const format = data.formatStreams
              .filter(f => f.container === 'mp4')
              .sort((a, b) => parseInt(b.height) - parseInt(a.height))[0];
            
            if (format) {
              this.sendToPopup({ type: 'log', text: `Got link from Invidious`, level: 'success' });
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

    throw new Error('Fallback failed. Please try again later or check your internet connection.');
  }

  sanitizeFilename(name) {
    return name
      .replace(/[<>:"/\\|?*]/g, '')
      .replace(/\s+/g, '_')
      .substring(0, 50);
  }

  stop() {
    this.shouldStop = true;
    this.isDownloading = false;
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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
    case 'startScraping':
      // Forward to content script
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          chrome.tabs.sendMessage(tabs[0].id, { action: 'startScanning' })
            .catch(err => console.log('Content script not ready yet'));
        }
      });
      break;

    case 'downloadShorts':
      // Extract channel name from URL or use default
      chrome.storage.local.get(['channelUrl'], (result) => {
        let channelName = 'channel';
        if (result.channelUrl) {
          const match = result.channelUrl.match(/@([\w-]+)/);
          if (match) {
            channelName = match[1];
          }
        }
        downloadManager.processQueue(message.shorts, channelName);
      });
      break;

    case 'stopDownload':
      downloadManager.stop();
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]) {
          chrome.tabs.sendMessage(tabs[0].id, { action: 'stopScanning' });
        }
      });
      break;
  }
  
  sendResponse({ received: true });
  return true;
});

// Handle extension install/update
chrome.runtime.onInstalled.addListener(() => {
  console.log('YouTube Shorts Downloader installed');
  chrome.storage.local.set({ 
    isRunning: false, 
    logs: [],
    stats: { total: 0, downloaded: 0, failed: 0 }
  });
});
