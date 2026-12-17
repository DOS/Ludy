import os

def resolve_file(filepath):
    with open(filepath, 'r', encoding='utf-8') as f:
        lines = f.readlines()
        
    resolved = []
    in_conflict = False
    for line in lines:
        if line.startswith('<<<<<<<'):
            in_conflict = True
        elif line.startswith('======='):
            pass
        elif line.startswith('>>>>>>>'):
            in_conflict = False
        else:
            resolved.append(line)
            
    with open(filepath, 'w', encoding='utf-8') as f:
        f.writelines(resolved)

resolve_file('apps/app/src/i18n/messages/en.ts')
resolve_file('apps/app/src/i18n/messages/vi.ts')
resolve_file('modules/finance/src/index.ts')
