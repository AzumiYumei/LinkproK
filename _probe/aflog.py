import subprocess, sys

def adb(*a):
    return subprocess.run(['adb', *a], capture_output=True).stdout.decode('utf-8', 'replace')

out = adb('logcat', '-d', '-v', 'brief')
keys = ('AppsFlyer', 'AF_', 'appsflyer', 'attribution', 'Attribution', 'referrer', 'GAID', 'adid')
for line in out.splitlines():
    if any(k in line for k in keys):
        sys.stdout.write(line[:220] + '\n')
