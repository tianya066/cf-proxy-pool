// Upstream free-proxy sources.
// Every entry is fetched on each refresh; failures are recorded in /api/stats
// and never abort the whole build.
//
// fields:
//   id          short stable identifier (used in per-entry `sources`)
//   name        human readable label
//   url         plain text list endpoint
//   protocol    default protocol when the line has no scheme prefix
//   region      CN | GLOBAL — best-effort tag from the source, not geo-IP
//   maxEntries  safety cap so one giant list cannot dominate the pool
//   timeout     per-source fetch timeout in ms

export const SOURCES = [
  {
    id: 'proxifly-cn',
    name: 'proxifly · CN',
    url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/CN/data.txt',
    protocol: 'http',
    region: 'CN',
    maxEntries: 1500,
    timeout: 15000,
  },
  {
    id: 'proxifly-all',
    name: 'proxifly · all',
    url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 2000,
    timeout: 20000,
  },
  {
    id: 'monosans-http',
    name: 'monosans · http',
    url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 2000,
    timeout: 15000,
  },
  {
    id: 'monosans-socks5',
    name: 'monosans · socks5',
    url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
    protocol: 'socks5',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 15000,
  },
  {
    id: 'monosans-socks4',
    name: 'monosans · socks4',
    url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt',
    protocol: 'socks4',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 15000,
  },
  {
    id: 'thespeedx-http',
    name: 'TheSpeedX · http',
    url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 2000,
    timeout: 15000,
  },
  {
    id: 'thespeedx-socks5',
    name: 'TheSpeedX · socks5',
    url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
    protocol: 'socks5',
    region: 'GLOBAL',
    maxEntries: 1500,
    timeout: 15000,
  },
  {
    id: 'mmpx12-http',
    name: 'mmpx12 · http',
    url: 'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 15000,
  },
  {
    id: 'aliilapro-http',
    name: 'ALIILAPRO · http',
    url: 'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 15000,
  },
  {
    id: 'vakhov-http',
    name: 'vakhov · fresh http',
    url: 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 15000,
  },
  {
    id: 'zloi-hideipme-http',
    name: 'hideip.me · http',
    url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 800,
    timeout: 15000,
  },
  {
    id: 'roosterkid-https',
    name: 'roosterkid · https',
    url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 500,
    timeout: 15000,
  },
  {
    id: 'proxy4parsing-http',
    name: 'proxy4parsing · http',
    url: 'https://raw.githubusercontent.com/proxy4parsing/proxy-list/main/http.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 1000,
    timeout: 20000,
  },
  {
    id: 'clarketm',
    name: 'clarketm · http',
    url: 'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt',
    protocol: 'http',
    region: 'GLOBAL',
    maxEntries: 800,
    timeout: 15000,
  },
  {
    id: '89ip',
    name: '89ip · CN',
    url: 'https://www.89ip.cn/tqdl.html?api=1&num=50&port=&address=%E4%B8%AD%E5%9B%BD&isp=',
    protocol: 'http',
    region: 'CN',
    maxEntries: 100,
    timeout: 15000,
  },
];
