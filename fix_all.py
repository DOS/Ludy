import os
import re

def fix_all():
    # 1. autofill-sign-in-form
    files_to_fix = [
        'apps/app/src/components/crm-enrichment-connectors-panel.tsx',
        'apps/app/src/components/hr-chat-settings-panel.tsx',
        'apps/app/src/routes/misa-amis-connections.tsx',
        'apps/app/src/components/project-github-settings.tsx'
    ]
    for file in files_to_fix:
        if not os.path.exists(file): continue
        with open(file, 'r') as f:
            content = f.read()
        content = content.replace('type="password" autoComplete="off"', 'type="password" autoComplete="new-password"')
        content = content.replace('autoComplete="off" type="password"', 'autoComplete="new-password" type="password"')
        if 'project-github-settings.tsx' in file:
            content = content.replace('type="password"', 'type="password" autoComplete="new-password"')
        with open(file, 'w') as f:
            f.write(content)

    # 2. IME safe enter
    for root, _, filenames in os.walk('apps/app/src'):
        for filename in filenames:
            if not filename.endswith(('.ts', '.tsx')): continue
            file = os.path.join(root, filename)
            with open(file, 'r') as f:
                content = f.read()
            orig = content
            
            def repl(m):
                v = m.group(1)
                return f"{v}.key === 'Enter' && !{v}.isComposing && {v}.keyCode !== 229"
            content = re.sub(r'\b(e|event)\.key === \'Enter\'(?!.*isComposing)(?!.*keyCode)', repl, content)
            
            def repl2(m):
                v = m.group(1)
                return f'{v}.key === "Enter" && !{v}.isComposing && {v}.keyCode !== 229'
            content = re.sub(r'\b(e|event)\.key === "Enter"(?!.*isComposing)(?!.*keyCode)', repl2, content)

            if content != orig:
                with open(file, 'w') as f:
                    f.write(content)
                    
    # 3. js/copying-array-methods
    js_fixes = [
        ('apps/app/src/components/messenger/thread-panel.tsx', r'\[\.\.\.\(repliesQuery\.data\?\.items \?\? \[\]\)\]\.sort', r'(repliesQuery.data?.items ?? []).toSorted'),
        ('apps/app/src/components/social-channel-sets.tsx', r'\[\.\.\.current\.slots\]\.sort', r'current.slots.toSorted'),
        ('apps/app/src/lib/highlights.ts', r'\[\.\.\.highlights\]\.sort', r'highlights.toSorted'),
        ('apps/app/src/lib/messenger.ts', r'\[\.\.\.messages\]\.sort', r'messages.toSorted'),
        ('apps/app/src/lib/tingee-collection.ts', r'\[\.\.\.intents\]\.sort', r'intents.toSorted')
    ]
    for file, search, replace in js_fixes:
        if not os.path.exists(file): continue
        with open(file, 'r') as f:
            content = f.read()
        content = re.sub(search, replace, content)
        with open(file, 'w') as f:
            f.write(content)

    # 4. promise-with-resolvers
    file = 'apps/app/src/routes/my-work.tsx'
    with open(file, 'r') as f:
        content = f.read()
    content = re.sub(
        r'const completeOutcome = new Promise<TodoCompleteResult \| null>\(\(resolve\) => \{\s*resolveComplete = resolve;\s*\}\);',
        r'const { promise: completeOutcome, resolve } = Promise.withResolvers<TodoCompleteResult | null>();\n        resolveComplete = resolve;',
        content
    )
    with open(file, 'w') as f:
        f.write(content)

if __name__ == '__main__':
    fix_all()