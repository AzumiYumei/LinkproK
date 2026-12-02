import json, subprocess, time, urllib.request

B = 'http://127.0.0.1:8787'
pid = subprocess.run(
    ['powershell', '-NoProfile', '-Command',
     '(Get-NetTCPConnection -LocalPort 8787 -State Listen).OwningProcess'],
    capture_output=True, text=True).stdout.strip().split()[0]


def rss():
    out = subprocess.run(['powershell', '-NoProfile', '-Command',
                          '(Get-Process -Id %s).WorkingSet64' % pid],
                         capture_output=True, text=True).stdout.strip()
    return round(int(out) / 1048576)


def post(path, obj):
    r = urllib.request.Request(B + path, data=json.dumps(obj).encode(),
                               headers={'content-type': 'application/json'})
    return json.load(urllib.request.urlopen(r, timeout=60))


run = post('/api/runs', {'templateId': 'flickreels-ctv', 'count': 4000,
                         'geoMode': 'all', 'concurrency': 400, 'windowHours': 0})
rid = run['run']['id']
print('run', rid, 'total', run['run']['stats']['total'])

t0 = time.time()
last = 0
while time.time() - t0 < 60:
    s = json.load(urllib.request.urlopen('%s/api/runs' % B, timeout=20))['rows'][0]
    d = s['stats']['done']
    print('%5.1fs rss=%4dMB done=%d sent=%d failed=%d err=%d' %
          (time.time() - t0, rss(), d, s['stats']['sent'], s['stats']['failed'], s['stats']['error']), flush=True)
    if s['state'] in ('finished', 'stopped'):
        break
    time.sleep(5)
    last = d

s = json.load(urllib.request.urlopen('%s/api/runs' % B, timeout=20))['rows'][0]
print('final', s['state'], s['stats'], 'rate/s', round(s['stats']['done'] / max(1, time.time() - t0), 1))
post('/api/runs/%s/stop' % rid, {})
detail = json.load(urllib.request.urlopen('%s/api/runs/%s?limit=5' % (B, rid), timeout=20))
print('detail rows', detail['ledger']['total'], 'summary', detail['summary'])
