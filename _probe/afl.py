import subprocess, sys

subprocess.run(['adb', 'shell', 'su -c "logcat -d -s AppsFlyer > /sdcard/afl.txt; chmod 644 /sdcard/afl.txt"'], capture_output=True, timeout=180)
subprocess.run(['adb', 'pull', '/sdcard/afl.txt', '_probe/afl.txt'], capture_output=True, timeout=60)
lines = open('_probe/afl.txt', encoding='utf-8', errors='replace').read().splitlines()
print('lines', len(lines))
for l in lines[-40:]:
    print(l[:200])
