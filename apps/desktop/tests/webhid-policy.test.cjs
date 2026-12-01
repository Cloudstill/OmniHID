const assert = require('node:assert/strict');
const test = require('node:test');
const {
  httpsOrigin, isAllowedWebHidOrigin, matchesWebHidDevice, pickWebHidDeviceId,
} = require('../dist-electron/webhid-policy.js');

test('official HTTPS URL is allowed, other origins and empty policies are not', () => {
  const allowed = new Set(['https://driver.example']);
  assert.equal(httpsOrigin('https://driver.example/setup'), 'https://driver.example');
  assert.equal(isAllowedWebHidOrigin('https://driver.example/setup', allowed), true);
  assert.equal(isAllowedWebHidOrigin('https://different.example/setup', allowed), false);
  assert.equal(isAllowedWebHidOrigin('http://driver.example/setup', allowed), false);
  assert.equal(isAllowedWebHidOrigin('https://driver.example/setup', new Set()), false);
});

test('chooser requires matching product and rejects ambiguous device identity', () => {
  const target = { vid: 0x1234, pid: 0x1000 };
  const paired = { deviceId: 'exact', vendorId: target.vid, productId: target.pid, serialNumber: 'A' };
  const other = { ...paired, deviceId: 'other', productId: 0x1001 };
  const twin = { ...paired, deviceId: 'twin', serialNumber: 'B' };
  assert.equal(matchesWebHidDevice(other, target), false);
  assert.equal(pickWebHidDeviceId([other], target), undefined);
  assert.equal(pickWebHidDeviceId([other, paired], target), 'exact');
  assert.equal(pickWebHidDeviceId([paired, twin], target), undefined);
  assert.equal(pickWebHidDeviceId([paired, twin], { ...target, serial: 'a' }), 'exact');
  assert.equal(pickWebHidDeviceId([paired], null), undefined);
});
