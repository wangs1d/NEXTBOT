import hashlib, time, secrets, subprocess

KEY = None
for line in open('/opt/nextbot/server/.env'):
    line = line.strip()
    if line.startswith('CDN_URL_AUTH_KEY1='):
        KEY = line.split('=', 1)[1].strip().strip('"').strip("'")

def sign(path):
    ts = str(int(time.time()))
    rand = secrets.token_hex(8)
    s = f"{path}-{ts}-{rand}-0-{KEY}"
    md5 = hashlib.md5(s.encode()).hexdigest()
    return f"https://dl.nextbot.top{path}?auth_key={ts}-{rand}-0-{md5}"

def head(url, label):
    out = subprocess.run(
        ['curl', '-sS', '-o', '/dev/null', '-D', '-', '--max-time', '30', url],
        capture_output=True, text=True).stdout
    lines = [l.strip() for l in out.splitlines()]
    status = lines[0] if lines else '?'
    keep = [l for l in lines if l.lower().startswith(('content-length', 'content-type', 'last-modified', 'x-cache', 'via'))]
    print(f'== {label}: {status}')
    for l in keep:
        print('   ', l)

head(sign('/NEXTBOT.apk'), 'APK')
head(sign('/0.2.10-to-0.2.11-a92f41c7.patch'), 'PATCH')
head('https://dl.nextbot.top/NEXTBOT.apk', 'APK-unsigned(should be 403)')