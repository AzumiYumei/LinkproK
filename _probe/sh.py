import subprocess, sys

CMD = sys.argv[1]
out = subprocess.run(['adb', 'shell', CMD], capture_output=True)
sys.stdout.write(out.stdout.decode('utf-8', 'replace'))
if out.returncode:
    sys.stderr.write(out.stderr.decode('utf-8', 'replace'))
