import subprocess, sys

out = subprocess.run(['adb', 'exec-out', 'logcat', '-d', '-s', 'AppsFlyer:*'], capture_output=True).stdout
txt = out.decode('utf-8', 'replace')
lines = txt.splitlines()
print('lines', len(lines))
for line in lines[-60:]:
    print(line[:200])
