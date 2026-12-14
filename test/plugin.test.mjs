import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createCloudflareClient,
  normalizeHostname,
  provisionNamedTunnel,
  zoneCandidates
} from '../src/cloudflare-api.mjs'
import { cloudflaredAsset } from '../src/cloudflared-binary.mjs'
import { findOrcaWebSocketPort, orcaCliCandidates, parseCliJson, portFromEndpoint } from '../src/orca-runtime.mjs'
import { qrSvg } from '../src/qr.mjs'
import { buildCloudflaredArgs, isConnectedLine, parseQuickTunnelHost } from '../src/tunnel-process.mjs'

test('reads the port of a ws:// endpoint', () => {
  assert.equal(portFromEndpoint('ws://127.0.0.1:6771'), 6771)
  assert.equal(portFromEndpoint('wss://example.com'), 443)
  assert.equal(portFromEndpoint('https://example.com:80'), null)
  assert.equal(portFromEndpoint(undefined), null)
})

test('port discovery asks Orca through its CLI, never Orca\'s files: setting, then orca pair, then default', async () => {
  const calls = []
  const run = async (cli, args) => {
    calls.push(args)
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { available: true, endpoint: 'ws://127.0.0.1:6770', pairingUrl: 'orca://pair?code=x' } }) }
  }
  assert.deepEqual(await findOrcaWebSocketPort({ override: 7000, cli: '/orca', run }), { port: 7000, source: 'setting' })
  assert.equal(calls.length, 0)
  assert.deepEqual(await findOrcaWebSocketPort({ cli: '/orca', run }), { port: 6770, source: 'orca' })
  assert.deepEqual(calls[0], ['pair', '--mobile', '--address', '127.0.0.1', '--json'])
  assert.ok(!calls[0].includes('--rotate'), 'must not replace a code that is on screen')
  const failing = async () => { throw new Error('no Orca') }
  assert.deepEqual(await findOrcaWebSocketPort({ cli: '/orca', run: failing }), { port: 6768, source: 'default' })
  assert.deepEqual(await findOrcaWebSocketPort({}), { port: 6768, source: 'default' })
})

test('finds the CLI bundled next to the Orca executable first', () => {
  const [first] = orcaCliCandidates({ platform: 'darwin', execPath: '/Applications/Orca.app/Contents/MacOS/Orca', pathEnv: '', home: '/Users/me' })
  assert.equal(first, '/Applications/Orca.app/Contents/Resources/bin/orca')
  const [linux] = orcaCliCandidates({ platform: 'linux', execPath: '/opt/Orca/orca', pathEnv: '', home: '/home/me' })
  assert.equal(linux, '/opt/Orca/resources/bin/orca-ide')
})

test('parses orca --json results and errors', () => {
  assert.deepEqual(parseCliJson('{"id":"x","ok":true,"result":{"available":true,"endpoint":"wss://a.b"}}'), {
    available: true,
    endpoint: 'wss://a.b'
  })
  assert.throws(() => parseCliJson('{"ok":false,"error":{"code":"x","message":"nope"}}'), /nope/)
})

test('parses quick tunnel announcements and connection lines', () => {
  const line = '2026-11-22T10:00:00Z INF |  https://brave-otter-river.trycloudflare.com                                      |'
  assert.equal(parseQuickTunnelHost(line), 'brave-otter-river.trycloudflare.com')
  assert.equal(parseQuickTunnelHost('ERR failed to request quick Tunnel: https://api.trycloudflare.com/tunnel'), null)
  assert.ok(isConnectedLine('INF Registered tunnel connection connIndex=0 location=sin01 protocol=quic'))
})

test('builds cloudflared arguments that never put the token on the command line', () => {
  assert.deepEqual(buildCloudflaredArgs({ mode: 'quick', port: 6768, configPath: '/c.yml' }), [
    'tunnel', '--no-autoupdate', '--config', '/c.yml', '--url', 'http://127.0.0.1:6768'
  ])
  assert.deepEqual(buildCloudflaredArgs({ mode: 'named', port: 6768, configPath: '/c.yml', token: 'secret' }), [
    'tunnel', '--no-autoupdate', '--config', '/c.yml', 'run'
  ])
})

test('picks a pinned, checksummed cloudflared asset per platform', () => {
  const asset = cloudflaredAsset('darwin', 'arm64')
  assert.match(asset.url, /releases\/download\/\d{4}\.\d+\.\d+\/cloudflared-darwin-arm64\.tgz$/)
  assert.match(asset.sha256, /^[0-9a-f]{64}$/)
  assert.equal(cloudflaredAsset('win32', 'x64').binaryName, 'cloudflared.exe')
  assert.throws(() => cloudflaredAsset('aix', 'ppc64'))
})

test('validates hostnames and zone candidates', () => {
  assert.equal(normalizeHostname(' Orca.Example.com. '), 'orca.example.com')
  assert.throws(() => normalizeHostname('https://orca.example.com'))
  assert.throws(() => normalizeHostname('orca.example.com:443'))
  assert.throws(() => normalizeHostname('localhost'))
  assert.deepEqual(zoneCandidates('a.b.example.com'), ['a.b.example.com', 'b.example.com', 'example.com'])
})

function fakeCloudflare({ dns = [], tunnels = [], configs = {} } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const path = url.replace('https://api.cloudflare.com/client/v4', '')
    const method = init.method
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined })
    let result
    if (method === 'GET' && path.startsWith('/zones?name=example.com')) result = [{ id: 'zone1', name: 'example.com', account: { id: 'acct1' } }]
    else if (method === 'GET' && path.startsWith('/zones?')) result = []
    else if (method === 'GET' && path.startsWith('/accounts/acct1/cfd_tunnel?')) {
      const name = new URLSearchParams(path.split('?')[1]).get('name')
      result = name ? tunnels.filter((tunnel) => tunnel.name === name) : tunnels
    } else if (method === 'GET' && path.endsWith('/configurations')) result = { config: configs[path.split('/')[4]] ?? null }
    else if (method === 'POST' && path === '/accounts/acct1/cfd_tunnel') result = { id: 'tun1', name: 'orca-desktop' }
    else if (method === 'PUT' && path.endsWith('/configurations')) result = {}
    else if (method === 'PUT' && path.startsWith('/zones/zone1/dns_records/')) result = {}
    else if (method === 'GET' && path.startsWith('/zones/zone1/dns_records?')) result = dns
    else if (method === 'POST' && path === '/zones/zone1/dns_records') result = { id: 'rec1' }
    else if (method === 'GET' && path.endsWith('/token')) result = 'tunnel-token'
    else return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${path}` }] }), { status: 400 })
    return new Response(JSON.stringify({ success: true, result }), { status: 200 })
  }
  return { calls, request: createCloudflareClient('api-token', fetchImpl) }
}

test('provisions a free-plan named tunnel pointing at the local Orca port', async () => {
  const { calls, request } = fakeCloudflare()
  const result = await provisionNamedTunnel({ request, hostname: 'orca.example.com', tunnelName: 'orca-desktop', port: 6768 })
  assert.equal(result.token, 'tunnel-token')
  assert.equal(result.tunnelId, 'tun1')
  const config = calls.find((call) => call.path.endsWith('/configurations'))
  assert.deepEqual(config.body.config.ingress[0], { hostname: 'orca.example.com', service: 'http://127.0.0.1:6768', originRequest: {} })
  const dns = calls.find((call) => call.method === 'POST' && call.path.endsWith('/dns_records'))
  assert.equal(dns.body.content, 'tun1.cfargotunnel.com')
  assert.equal(dns.body.proxied, true)
})

const writes = (calls) => calls.filter((call) => call.method !== 'GET')
const provision = (request) => provisionNamedTunnel({ request, hostname: 'orca.example.com', tunnelName: 'orca-desktop', port: 6768 })

test('refuses to overwrite an unrelated DNS record, before routing the tunnel', async () => {
  const { calls, request } = fakeCloudflare({ dns: [{ id: 'r', type: 'A', name: 'orca.example.com', content: '1.2.3.4' }] })
  await assert.rejects(provision(request), /already has a DNS record/)
  assert.deepEqual(writes(calls), [], 'no tunnel, route or DNS record was written')
})

test('refuses a hostname whose CNAME points at another Cloudflare Tunnel', async () => {
  const { calls, request } = fakeCloudflare({
    tunnels: [{ id: 'other', name: 'homelab', remote_config: false }],
    dns: [{ id: 'r', type: 'CNAME', name: 'orca.example.com', content: 'other.cfargotunnel.com', proxied: true }]
  })
  await assert.rejects(provision(request), /already points at the Cloudflare Tunnel "homelab"/)
  assert.deepEqual(writes(calls), [])
})

test('refuses a CNAME to an unknown tunnel that the plugin did not create', async () => {
  const { calls, request } = fakeCloudflare({
    dns: [{ id: 'r', type: 'CNAME', name: 'orca.example.com', content: 'gone.cfargotunnel.com', proxied: true }]
  })
  await assert.rejects(provision(request), /already points at another Cloudflare Tunnel/)
  assert.deepEqual(writes(calls), [])
})

test('refuses a hostname another tunnel routes, even before its DNS record exists', async () => {
  const { calls, request } = fakeCloudflare({
    tunnels: [{ id: 'other', name: 'homelab', remote_config: true }],
    configs: { other: { ingress: [{ hostname: 'Orca.Example.com', service: 'http://localhost:8080' }, { service: 'http_status:404' }] } }
  })
  await assert.rejects(provision(request), /"homelab" already routes orca\.example\.com/)
  assert.deepEqual(writes(calls), [])
})

test('will not take over a locally managed tunnel that has the plugin\'s tunnel name', async () => {
  const { calls, request } = fakeCloudflare({ tunnels: [{ id: 'tunL', name: 'orca-desktop', remote_config: false }] })
  await assert.rejects(provision(request), /managed by a local cloudflared config/)
  assert.deepEqual(writes(calls), [])
})

test('reuses its own tunnel and DNS record without rewriting DNS', async () => {
  const { calls, request } = fakeCloudflare({
    tunnels: [{ id: 'tun1', name: 'orca-desktop', remote_config: true }],
    configs: { tun1: { ingress: [{ hostname: 'orca.example.com', service: 'http://127.0.0.1:6768' }] } },
    dns: [{ id: 'r', type: 'CNAME', name: 'orca.example.com', content: 'TUN1.cfargotunnel.com', proxied: true }]
  })
  assert.equal((await provision(request)).tunnelId, 'tun1')
  assert.deepEqual(writes(calls).map((call) => call.method + ' ' + call.path), ['PUT /accounts/acct1/cfd_tunnel/tun1/configurations'])
})

test('re-points its own DNS record left behind by a deleted tunnel', async () => {
  const { calls, request } = fakeCloudflare({
    dns: [{ id: 'r', type: 'CNAME', name: 'orca.example.com', content: 'deleted.cfargotunnel.com', proxied: true, comment: 'Orca Cloudflare Relay plugin' }]
  })
  await provision(request)
  const put = calls.find((call) => call.method === 'PUT' && call.path === '/zones/zone1/dns_records/r')
  assert.equal(put.body.content, 'tun1.cfargotunnel.com')
})

test('renders a QR code as SVG', () => {
  const svg = qrSvg('orca://pair?code=abc')
  assert.match(svg, /^<svg [^>]*viewBox="0 0 \d+ \d+"/)
  assert.match(svg, /<path d="M/)
})
