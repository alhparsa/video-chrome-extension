/*
 * Saves the current video frame as a PNG.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  function createScreenshotController() {
    async function captureFrame(video) {
      if (!video || video.tagName !== 'VIDEO' || !video.videoWidth || !video.videoHeight) {
        return { ok: false, message: 'No video frame to capture yet' };
      }

      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      let blob = null;
      try {
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      } catch (_error) {
        // Cross-origin video without CORS taints the canvas; reading it throws.
        return { ok: false, message: 'This site does not allow screenshots of its video' };
      }
      if (!blob) {
        return { ok: false, message: 'Could not capture this frame' };
      }

      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = buildFileName(video);
      link.rel = 'noopener';
      link.click();
      // Revoking straight away can cancel the download before it starts.
      setTimeout(() => URL.revokeObjectURL(url), 30000);

      return { ok: true, message: 'Screenshot saved', width: canvas.width, height: canvas.height };
    }

    return { captureFrame };
  }

  function buildFileName(video) {
    const title = (document.title || 'video')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'video';
    const time = core.formatTime(video.currentTime).replace(/:/g, '-');
    return `${title} @ ${time}.png`;
  }

  root.screenshot = { createScreenshotController, buildFileName };
})();
