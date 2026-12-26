const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../../src/shared/core.js');
require('../../src/content/cast-sender.js');
const { installFakeCast } = require('../support/fake-cast.js');

const { createCastSender, MESSAGES, MEDIA_NAMESPACE } = globalThis.VelocityPlayer.castSender;

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

// A sender wired to a fake Chrome + device. `fake` is the device side.
function setup(options = {}) {
  const api = { isSecureContext: true, navigator: { userActivation: { isActive: true } } };
  installFakeCast(options, api);
  const events = [];
  const sender = createCastSender({
    api,
    clientId: '1700000000000123',
    onChange: (type, detail) => events.push([type, detail])
  });
  return { sender, fake: api.__fakeCast, events, api };
}

const MP4 = core.castMediaInfo({ url: 'https://media.example/film.mp4', kind: 'file', ok: true }, { title: 'A film' });
const sent = (fake, type) => fake.log.filter((entry) => entry.type === type);
const dropped = (fake) => fake.log.filter((entry) => entry.dropped);

test('asks Chrome for the Default Media Receiver with a cast: URL', async () => {
  const { sender, fake } = setup();
  assert.equal(sender.isSupported(), true);
  const [request] = fake.requests;
  assert.equal(request.appId, 'CC1AD845');
  assert.deepEqual(request.params, {
    clientId: '1700000000000123',
    autoJoinPolicy: 'tab_and_origin_scoped',
    defaultActionPolicy: 'create_session',
    launchTimeout: '60000'
  });
});

test('reports whether Chrome knows of a device, and follows changes', async () => {
  const { sender, fake, events } = setup({ devices: false });
  assert.equal(sender.hasDevices(), false);
  sender.watchDevices();
  sender.watchDevices(); // asked once
  await tick();
  assert.equal(fake.log.filter((entry) => entry.call === 'getAvailability').length, 1);
  assert.equal(sender.hasDevices(), false);

  fake.setDevices(true);
  assert.equal(sender.hasDevices(), true);
  fake.setDevices(false);
  assert.equal(sender.hasDevices(), false);
  assert.deepEqual(events, [['devices', true], ['devices', false]]);
});

test('opens the picker synchronously, then waits for the app to start on the device', async () => {
  const { sender, fake, events } = setup({ deviceName: 'Mum & Dad\'s <TV>' });
  const beginning = sender.begin();
  // start() ran before anything asynchronous: Chrome needs the user gesture.
  assert.deepEqual(fake.log.at(-1), { call: 'start', gesture: true });
  assert.equal(sender.getStatus().phase, 'picking');

  const session = await beginning;
  assert.deepEqual(session, { ok: true, deviceName: 'Mum & Dad\'s <TV>' });
  assert.equal(sender.getStatus().phase, 'ready');
  assert.deepEqual(events.filter(([type]) => type === 'phase').map(([, phase]) => phase), ['picking', 'launching', 'ready']);

  // A second start while one is running is refused.
  assert.deepEqual(await sender.begin(), { ok: false, message: MESSAGES.busy });
});

test('loads a stream and tracks what the device reports', async () => {
  const { sender, fake } = setup();
  await sender.begin();
  assert.deepEqual(await sender.load(MP4, { currentTime: 42.5 }), { ok: true });
  assert.equal(sender.getStatus().phase, 'casting');

  const [load] = sent(fake, 'LOAD');
  assert.equal(load.body.sessionId, 'fake-session-1');
  assert.equal(load.body.autoplay, true);
  assert.equal(load.body.currentTime, 42.5);
  assert.deepEqual(load.body.media, {
    contentId: 'https://media.example/film.mp4',
    contentUrl: 'https://media.example/film.mp4',
    contentType: 'video/mp4',
    streamType: 'BUFFERED',
    metadata: { metadataType: 0, title: 'A film' }
  });
  assert.equal(fake.receiver.playerState, 'PLAYING');
  assert.equal(sender.getStatus().playerState, 'PLAYING');
  assert.deepEqual(dropped(fake), [], 'Chrome accepted every message');
});

test('a live stream is loaded without a start position', async () => {
  const { sender, fake } = setup();
  await sender.begin();
  const live = core.castMediaInfo({ url: 'https://media.example/live.m3u8', kind: 'hls', ok: true, live: true });
  await sender.load(live, { currentTime: undefined });
  const [load] = sent(fake, 'LOAD');
  assert.equal('currentTime' in load.body, false);
  assert.equal(load.body.media.streamType, 'LIVE');
});

test('counts the position on between reports while playing', async () => {
  let clock = 1000;
  const api = { isSecureContext: true };
  installFakeCast({}, api);
  const sender = createCastSender({ api, clientId: '1', now: () => clock });
  await sender.begin();
  await sender.load(MP4, { currentTime: 10 });

  clock += 4000;
  assert.equal(sender.getStatus().currentTime, 14);
  api.__fakeCast.setPlayer({ playerState: 'PAUSED', currentTime: 14 });
  clock += 4000;
  assert.equal(sender.getStatus().currentTime, 14, 'paused: stays put');
  api.__fakeCast.setPlayer({ playerState: 'PLAYING', playbackRate: 2 });
  clock += 3000;
  assert.equal(sender.getStatus().currentTime, 20, 'double speed');
});

test('seek, pause, play, speed and volume reach the device', async () => {
  const { sender, fake } = setup();
  await sender.begin();
  await sender.load(MP4, { currentTime: 0 });

  assert.equal((await sender.seekTo(90)).type, 'MEDIA_STATUS');
  assert.equal(fake.receiver.currentTime, 90);
  assert.equal(sent(fake, 'SEEK')[0].body.mediaSessionId, 1);

  await sender.pause();
  assert.equal(fake.receiver.playerState, 'PAUSED');
  assert.equal(sender.getStatus().playerState, 'PAUSED');
  await sender.play();
  assert.equal(fake.receiver.playerState, 'PLAYING');

  // Speed is not among the commands Chrome relays, so it travels as a
  // message on the media channel.
  assert.deepEqual(await sender.setRate(1.5), { type: 'OK' });
  const [rate] = sent(fake, 'app_message');
  assert.equal(rate.namespace, MEDIA_NAMESPACE);
  const { requestId, ...rateMessage } = rate.message;
  assert.deepEqual(rateMessage, { type: 'SET_PLAYBACK_RATE', mediaSessionId: 1, playbackRate: 1.5 });
  assert.ok(Number.isInteger(requestId) && requestId > 1000000, 'a request id well away from the ones Chrome hands out');
  assert.equal(sender.getStatus().rate, 1.5);
  // The device clamps; the sender shows what the device took.
  await sender.setRate(4);
  await tick();
  assert.equal(sender.getStatus().rate, 2);

  assert.equal(sender.getStatus().volume, 0.5);
  assert.deepEqual(await sender.setDeviceVolume(0.3), { type: 'OK' });
  assert.deepEqual(fake.receiver.volume, { level: 0.3, muted: false });
  // The device's first report after that still carries the old level.
  assert.equal(sender.getStatus().volume, 0.3);
  await tick();
  assert.equal(sender.getStatus().volume, 0.3);
  assert.deepEqual(sent(fake, 'SET_VOLUME')[0].body.volume, { level: 0.3 }, 'level only: a muted device stays muted');

  assert.deepEqual(dropped(fake), []);
});

test('a device that stalls to buffer reports a speed of 0: the speed setting and the position hold', async () => {
  let clock = 1000;
  const api = { isSecureContext: true };
  installFakeCast({}, api);
  const fake = api.__fakeCast;
  const sender = createCastSender({ api, clientId: '1', now: () => clock });
  await sender.begin();
  await sender.load(MP4, { currentTime: 20 });
  await sender.setRate(1.5);
  await tick();
  assert.equal(sender.getStatus().rate, 1.5);

  // Exactly what a Chromecast sent in a real cast: PLAYING, speed 0.
  fake.connection.mediaStatus(undefined, { currentTime: 30, playbackRate: 0 });
  clock += 5000;
  assert.equal(sender.getStatus().rate, 1.5, 'still set to 1.5x');
  assert.equal(sender.getStatus().currentTime, 30, 'not counted on while stalled');

  fake.setPlayer({ currentTime: 30 });
  clock += 2000;
  assert.equal(sender.getStatus().currentTime, 33, 'counting again, at 1.5x');
});

test('quick volume changes add up even though the device confirms late', async () => {
  let clock = 1000;
  const api = { isSecureContext: true };
  installFakeCast({}, api);
  const sender = createCastSender({ api, clientId: '1', now: () => clock });
  await sender.begin();
  await sender.load(MP4);
  assert.equal(sender.getStatus().volume, 0.5);

  // Two steps in a row, each computed from what getStatus() says.
  sender.setDeviceVolume(sender.getStatus().volume + 0.05);
  sender.setDeviceVolume(sender.getStatus().volume + 0.05);
  await tick();
  assert.equal(Math.round(api.__fakeCast.receiver.volume.level * 100), 60);
  assert.equal(Math.round(sender.getStatus().volume * 100), 60);

  // Later, the device's own value is what counts (changed with its remote).
  clock += 5000;
  api.__fakeCast.receiver.volume = { level: 0.2, muted: false };
  api.__fakeCast.connection.sessionMessage('update_session');
  assert.equal(sender.getStatus().volume, 0.2);
});

test('commands before anything is loaded go nowhere', async () => {
  const { sender, fake } = setup();
  assert.deepEqual(await sender.seekTo(5), { type: 'NO_MEDIA' });
  await sender.begin();
  assert.deepEqual(await sender.play(), { type: 'NO_MEDIA' });
  assert.deepEqual(await sender.setRate(2), { type: 'NO_MEDIA' });
  assert.equal(fake.log.filter((entry) => entry.type).length, 0);
});

test('stop ends the player on the device and reports where it got to', async () => {
  const { sender, fake, events } = setup();
  await sender.begin();
  await sender.load(MP4, { currentTime: 12 });
  await sender.seekTo(77);

  sender.stop();
  assert.equal(sender.isActive(), false);
  const [, ended] = events.find(([type]) => type === 'ended');
  assert.equal(ended.reason, 'stopped');
  assert.equal(ended.last.phase, 'casting');
  assert.equal(Math.round(ended.last.currentTime), 77);
  await tick();
  assert.equal(sent(fake, 'STOP').length, 1);
  assert.equal(fake.receiver, null);

  // And it can be started again.
  assert.equal((await sender.begin()).ok, true);
});

test('the user closing the picker is not an error', async () => {
  const { sender } = setup({ pick: 'dismiss' });
  const result = await sender.begin();
  assert.equal(result.ok, false);
  assert.equal(result.dismissed, true);
  assert.equal(sender.isActive(), false);
});

test('failures to start are explained', async () => {
  const none = setup({ pick: 'none' });
  assert.equal((await none.sender.begin()).message, MESSAGES.noDevice);

  const gesture = setup({ requireGesture: true });
  gesture.api.navigator.userActivation.isActive = false;
  const noGesture = await gesture.sender.begin();
  assert.equal(noGesture.message, MESSAGES.gesture);
  assert.match(noGesture.detail, /InvalidAccessError/);

  const launch = setup({ launch: 'error' });
  const failed = await launch.sender.begin();
  assert.equal(failed.ok, false);
  assert.equal(failed.message, MESSAGES.launch);
  assert.equal(failed.detail, 'session_error Launch failed');
  assert.equal(launch.sender.isActive(), false);
});

test('a stream the device refuses is reported, both ways it can happen', async () => {
  const refused = setup({ load: 'fail' });
  await refused.sender.begin();
  const result = await refused.sender.load(MP4);
  assert.equal(result.ok, false);
  assert.equal(result.message, MESSAGES.load);
  assert.equal(result.detail, 'LOAD_FAILED 104');
  assert.equal(refused.sender.getStatus().phase, 'ready');

  // Accepted, then the player fails to fetch it: it goes idle with ERROR.
  const errored = setup({ load: 'error' });
  await errored.sender.begin();
  assert.equal((await errored.sender.load(MP4)).ok, true);
  await tick();
  assert.deepEqual(errored.events.find(([type]) => type === 'idle'), ['idle', 'ERROR']);
});

test('the device being stopped from elsewhere ends the cast here', async () => {
  const { sender, fake, events } = setup();
  await sender.begin();
  await sender.load(MP4, { currentTime: 30 });
  fake.stopFromDevice();
  assert.equal(sender.isActive(), false);
  assert.equal(events.filter(([type]) => type === 'ended').length, 1);
  // Commands after that resolve instead of hanging.
  assert.deepEqual(await sender.seekTo(1), { type: 'NO_MEDIA' });
});

test('casting is unavailable without the API, on insecure pages and in sandboxed frames', async () => {
  const missing = createCastSender({ api: {} });
  assert.equal(missing.isSupported(), false);
  assert.deepEqual(await missing.begin(), { ok: false, message: MESSAGES.unsupported });

  const insecure = { isSecureContext: false };
  installFakeCast({}, insecure);
  assert.equal(createCastSender({ api: insecure }).isSupported(), false);

  const sandboxed = {
    isSecureContext: true,
    PresentationRequest: function Sandboxed() {
      throw Object.assign(new Error('sandboxed'), { name: 'SecurityError' });
    }
  };
  const blocked = createCastSender({ api: sandboxed });
  assert.equal(blocked.isSupported(), false);
  assert.deepEqual(await blocked.begin(), { ok: false, message: MESSAGES.blocked });
});
