import subprocess, sys

pkg = 'com.kwshortvideo.kalostv'

def sh(c):
    return subprocess.run(['adb', 'shell', c], capture_output=True).stdout.decode('utf-8', 'replace')

print('prefs:')
print(sh(f"su -c 'ls -la /data/data/{pkg}/shared_prefs/'"))
print('cache dir:')
print(sh(f"su -c 'ls -laR /data/data/{pkg}/files/AFRequestCache'"))
print('prefs head:')
print(sh(f"su -c 'head -c 1500 /data/data/{pkg}/shared_prefs/appsflyer-data.xml'"))
