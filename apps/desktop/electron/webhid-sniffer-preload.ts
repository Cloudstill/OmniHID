import { ipcRenderer, webFrame } from 'electron';

// Read-only WebHID sniffer tap injected into the WebContentsView main world.
// Strictly observational: forwards copies of report bytes to OmniHID for declarative protocol authoring.
const SNIFFER_BOOTSTRAP = `(() => {
  if (window.__OMNIHID_SNIFFER_INSTALLED__) return;
  window.__OMNIHID_SNIFFER_INSTALLED__ = true;

  const toHex = (buf) => Array.from(buf).map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  const normalizeBytes = (data) => {
    if (!data) return [];
    if (data instanceof DataView) {
      return Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    if (ArrayBuffer.isView(data)) {
      return Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    if (data instanceof ArrayBuffer) {
      return Array.from(new Uint8Array(data));
    }
    return [];
  };

  const emit = (direction, device, reportId, bytes) => {
    try {
      window.postMessage({
        __omnihid_sniffer__: true,
        payload: {
          timestamp: new Date().toISOString(),
          direction,
          reportId: Number(reportId) || 0,
          vid: device?.vendorId ?? 0,
          pid: device?.productId ?? 0,
          deviceName: device?.productName ?? 'HID Device',
          bytes,
          hex: toHex(bytes),
        }
      }, '*');
    } catch {}
  };

  const attachInputTap = (dev) => {
    if (!dev || dev.__omnihidInputTapped) return;
    dev.__omnihidInputTapped = true;
    try {
      dev.addEventListener('inputreport', (evt) => {
        const bytes = normalizeBytes(evt.data);
        emit('IN', dev, evt.reportId, bytes);
      });
    } catch {}
  };

  if (typeof HIDDevice !== 'undefined' && HIDDevice.prototype) {
    const origSend = HIDDevice.prototype.sendReport;
    if (origSend) {
      HIDDevice.prototype.sendReport = function(reportId, data) {
        attachInputTap(this);
        emit('OUT', this, reportId, normalizeBytes(data));
        return origSend.apply(this, arguments);
      };
    }

    const origFeature = HIDDevice.prototype.sendFeatureReport;
    if (origFeature) {
      HIDDevice.prototype.sendFeatureReport = function(reportId, data) {
        attachInputTap(this);
        emit('FEATURE_OUT', this, reportId, normalizeBytes(data));
        return origFeature.apply(this, arguments);
      };
    }

    const origOpen = HIDDevice.prototype.open;
    if (origOpen) {
      HIDDevice.prototype.open = function() {
        attachInputTap(this);
        return origOpen.apply(this, arguments);
      };
    }
  }
})();`;

void webFrame.executeJavaScript(SNIFFER_BOOTSTRAP).catch(() => {});

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (msg && msg.__omnihid_sniffer__ === true && msg.payload) {
    ipcRenderer.send('omnihid:sniffer-packet', msg.payload);
  }
});
