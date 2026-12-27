import sqlite3, json
con = sqlite3.connect('file:/root/.local/share/Nextbot/data/agentic_memory/memory-primary.db?mode=ro', uri=True)
cur = con.cursor()
cols = [c[1] for c in cur.execute('pragma table_info(memory_facts)')]
print(cols)
rows = cur.execute("select * from memory_facts where actor_id like '2378709729%'").fetchall()
print('rows', len(rows))
for r in rows:
    d = dict(zip(cols, r))
    s = json.dumps(d, ensure_ascii=False)
    if any(w in s for w in ['作息', '睡', '熬', '夜猫', '晚', '凌晨']):
        print(s[:800])