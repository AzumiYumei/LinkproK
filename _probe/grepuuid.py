import re, subprocess

def sh(cmd):
    return subprocess.run(['adb', 'shell', cmd], capture_output=True).stdout.decode('utf-8', 'replace')

print(sh("su -c 'grep -rlE \"[0-9a-f]{8}-[0-9a-f]{4}\" /data/data/com.google.android.gms/shared_prefs 2>/dev/null'"))
print('---- files dir')
print(sh("su -c 'grep -rlE \"[0-9a-f]{8}-[0-9a-f]{4}\" /data/data/com.google.android.gms/files 2>/dev/null | head -20'"))
