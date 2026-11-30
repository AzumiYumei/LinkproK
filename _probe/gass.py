import re, subprocess

def sh(cmd):
    return subprocess.run(['adb', 'shell', cmd], capture_output=True).stdout.decode('utf-8', 'replace')

for db in ['gass.db', 'dg.db', 'metadata.db', 'node.db']:
    out = sh(f"su -c 'cat /data/data/com.google.android.gms/databases/{db}'")
    hits = re.findall(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', out)
    print(db, len(out), sorted(set(hits))[:8])
