// Content script for YouTube Shorts page interaction

class YouTubeShortsScanner {
  constructor() {
    this.shorts = [];
    this.isScanning = false;
    this.scrollAttempts = 0;
    this.maxScrollAttempts = 100; // Safety limit
    this.lastShortsCount = 0;
    this.noNewShortsCount = 0;
  }

  async startScanning() {
    if (this.isScanning) return;
    
    this.isScanning = true;
    this.shorts = [];
    this.scrollAttempts = 0;
    this.lastShortsCount = 0;
    this.noNewShortsCount = 0;

    this.sendMessage({ type: 'status', text: 'Scanning for shorts...', status: 'downloading' });
    this.sendMessage({ type: 'log', text: 'Started scanning shorts page', level: 'info' });

    // Wait for page to fully load
    await this.waitForPageLoad();
    
    // Check if we're on the shorts page
    if (!this.isOnShortsPage()) {
      this.sendMessage({ type: 'error', text: 'Not on a YouTube Shorts page. Please navigate to a channel\'s Shorts tab.' });
      this.isScanning = false;
      return;
    }

    // Start scrolling and collecting
    await this.scrollAndCollect();
  }

  isOnShortsPage() {
    return window.location.pathname.includes('/shorts') || 
           window.location.href.includes('/@') ||
           document.querySelector('ytd-rich-grid-renderer');
  }

  async waitForPageLoad() {
    return new Promise((resolve) => {
      if (document.readyState === 'complete') {
        setTimeout(resolve, 1000);
      } else {
        window.addEventListener('load', () => setTimeout(resolve, 1000));
      }
    });
  }

  async scrollAndCollect() {
    while (this.isScanning && this.scrollAttempts < this.maxScrollAttempts) {
      // Collect current visible shorts
      const newShorts = this.collectShortsFromPage();
      
      if (newShorts.length > this.lastShortsCount) {
        this.noNewShortsCount = 0;
        this.lastShortsCount = newShorts.length;
        this.sendMessage({ 
          type: 'log', 
          text: `Found ${newShorts.length} shorts so far...`, 
          level: 'info' 
        });
        this.sendMessage({
          type: 'stats',
          stats: { total: newShorts.length }
        });
      } else {
        this.noNewShortsCount++;
      }

      // Check if we've reached the bottom (no new content after several scrolls)
      if (this.noNewShortsCount >= 5) {
        this.sendMessage({ 
          type: 'log', 
          text: 'Reached the bottom of the page', 
          level: 'success' 
        });
        break;
      }

      // Scroll down
      window.scrollTo({
        top: document.documentElement.scrollHeight,
        behavior: 'smooth'
      });

      this.scrollAttempts++;
      
      // Wait for new content to load
      await this.delay(1500);
    }

    // Final collection
    this.shorts = this.collectShortsFromPage();
    
    this.sendMessage({ 
      type: 'status', 
      text: `Found ${this.shorts.length} shorts`, 
      status: 'active' 
    });
    this.sendMessage({ 
      type: 'log', 
      text: `✅ Collected ${this.shorts.length} shorts URLs`, 
      level: 'success' 
    });
    this.sendMessage({
      type: 'stats',
      stats: { total: this.shorts.length }
    });

    // Reverse the array to get bottom-to-top order (oldest first)
    this.shorts.reverse();

    // Start downloading
    if (this.shorts.length > 0) {
      this.sendMessage({
        type: 'log',
        text: 'Starting downloads (oldest first)...',
        level: 'info'
      });
      
      // Send shorts to background for download
      chrome.runtime.sendMessage({
        action: 'downloadShorts',
        shorts: this.shorts
      });
    } else {
      this.sendMessage({
        type: 'error',
        text: 'No shorts found on this page'
      });
    }

    this.isScanning = false;
  }

  collectShortsFromPage() {
    const shorts = [];
    const seenUrls = new Set();

    // Multiple selectors for different YouTube layouts
    const selectors = [
      'a[href*="/shorts/"]',
      'ytd-rich-item-renderer a[href*="/shorts/"]',
      'ytd-grid-video-renderer a[href*="/shorts/"]',
      'ytd-video-renderer a[href*="/shorts/"]'
    ];

    selectors.forEach(selector => {
      document.querySelectorAll(selector).forEach(element => {
        const href = element.getAttribute('href');
        if (href && href.includes('/shorts/')) {
          const fullUrl = href.startsWith('http') ? href : `https://www.youtube.com${href}`;
          
          // Extract video ID
          const match = fullUrl.match(/\/shorts\/([\w-]+)/);
          if (match && !seenUrls.has(match[1])) {
            seenUrls.add(match[1]);
            
            // Try to get title
            const titleElement = element.querySelector('#video-title') || 
                                element.closest('ytd-rich-item-renderer')?.querySelector('#video-title') ||
                                element.closest('ytd-grid-video-renderer')?.querySelector('#video-title');
            
            shorts.push({
              id: match[1],
              url: fullUrl,
              title: titleElement?.textContent?.trim() || `Short_${match[1]}`
            });
          }
        }
      });
    });

    return shorts;
  }

  stopScanning() {
    this.isScanning = false;
    this.sendMessage({ type: 'log', text: 'Scanning stopped', level: 'error' });
  }

  delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  sendMessage(message) {
    chrome.runtime.sendMessage(message).catch(() => {
      // Popup might be closed
    });
  }
}

// Initialize scanner
const scanner = new YouTubeShortsScanner();

// Listen for messages from popup/background
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'startScanning') {
    scanner.startScanning();
    sendResponse({ status: 'started' });
  } else if (message.action === 'stopScanning') {
    scanner.stopScanning();
    sendResponse({ status: 'stopped' });
  }
  return true;
});

// Auto-detect if we landed on a shorts page from popup navigation
setTimeout(() => {
  chrome.storage.local.get(['downloadState', 'channelUrl'], (result) => {
    if (result.downloadState === 'running' && window.location.href.includes(result.channelUrl?.split('/shorts')[0])) {
      scanner.startScanning();
    }
  });
}, 2000);
