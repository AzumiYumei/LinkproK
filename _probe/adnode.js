import re, subprocess, time

def adb(*args):
    return subprocess.run(['adb', *args], capture_output=True)

def sh(cmd):
    return adb('shell', cmd)

def tx(cmd):
    return sh(cmd).stdout.decode('utf-8', 'replace')

DB = '/data/data/com.google.android.gms/databases/node.db'
OLD = '78a17ae1-f5da-4984-9c85-3b1bf160e860'
NEW = 'aa11bb22-cc33-4dd4-8ee5-ff6677889900'

def dump():
    tx(f"su -c 'cp {DB} /sdcard/n2.db; chmod 644 /sdcard/n2.db'")
    adb('pull', '/sdcard/n2.db', '_probe/n2.db')
    b = open('_probe/n2.db', 'rb').read()
    return sorted(set(re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', b.decode('latin1'))))

print('before:', dump())
tx('am force-stop com.google.android.gms')
time.sleep(2)
print(tx(f"su -c 'sed -i s/{OLD}/{NEW}/ {DB}'"))
print(tx("su -c 'sed -i \"s|<string name=\\\"adid_key\\\">[^<]*<|<string name=\\\"adid_key\\\"><|\" /data/data/com.google.android.gms/shared_prefs/adid_settings.xml'"))
print('edited:', dump())
tx('am startservice com.google.android.gms/.ads.identifier.service.AdvertisingIdService')
time.sleep(8)
print(tx('pidof com.google.android.gms'))
print('after :', dump())
