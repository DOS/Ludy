import re

with open('apps/kernel/test/finance-books-health.db.test.ts', 'r', encoding='utf-8') as f:
    code = f.read()

# Replace the person function
code = code.replace("""  async function person(role: string): Promise<string> {
    const userId = randomUUID();
    await upsertIdentity(db, { userId: userId, email: `${role}@example.com`, name: role, phone: null, type: 'google' });
    return userId;
  }""", """  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@health.test`, name: null });""")

with open('apps/kernel/test/finance-books-health.db.test.ts', 'w', encoding='utf-8') as f:
    f.write(code)
