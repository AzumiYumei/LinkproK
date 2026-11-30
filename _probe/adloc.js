import re, subprocess, time

def sh(cmd):
    return subprocess.run(['adb', 'shell', cmd], capture_output=True).stdout.decode('utf-8', 'replace')

def uuid_in(path):
    out = sh(f"su -c 'cat {path}'")
    return sorted(set(re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', out)))

db = '/data/data/com.google.android.gms/databases/node.db'
print('before:', uuid_in(db))

print(sh("dumpsys activity service com.google.android.gms/.ads.identifier.service.AdvertisingIdService")[:600])

sh("am force-stop com.google.android.gms")
sh("su -c 'sed -i \"s|<string name=\\\"adid_key\\\">[^<]*<|<string name=\\\"adid_key\\\"><|\" /data/data/com.google.android.gms/shared_prefs/adid_settings.xml'")
time.sleep(2)
print('after prefs:', sh("su -c 'cat /data/data/com.google.android.gms/shared_prefs/adid_settings.xml'"))
sh("am startservice com.google.android.gms/.ads.identifier.service.AdvertisingIdService")
time.sleep(6)
print('after:', uuid_in(db))
print(sh("dumpsys activity service com.google.android.gms/.ads.identifier.service.AdvertisingIdService")[:600])
