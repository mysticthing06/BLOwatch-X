const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('blowatchDesktop', {
  isDesktop: true,
  bridgeUrl: 'http://127.0.0.1:4747',
  mediamtxHlsUrl: 'http://127.0.0.1:8888',
  mediamtxWebrtcUrl: 'http://127.0.0.1:8889',
});
