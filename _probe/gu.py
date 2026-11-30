import re, subprocess, sys

cmd = "su -c 'grep -aoE \"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\" /data/data/com.google.android.gms/databases/node.db | sort | uniq -c'"
out = subprocess.run(['adb', 'shell', cmd], capture_output=True)
sys.stdout.write(out.stdout.decode('utf-8', 'replace'))
sys.stderr.write(out.stderr.decode('utf-8', 'replace'))
