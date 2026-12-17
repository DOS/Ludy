import re

with open('apps/app/src/components/books-health-card.tsx', 'r', encoding='utf-8') as f:
    code = f.read()

# Replace pillColor
old_pill = """            const pillColor = item.severity === 'critical' ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90' : 
                              item.severity === 'warning' ? 'bg-warning text-warning-foreground hover:bg-warning/90' : 
                              'bg-muted text-muted-foreground hover:bg-muted/80';"""
new_pill = """            const pillColor =
              item.severity === 'critical'
                ? 'border border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/20 dark:bg-destructive/20'
                : item.severity === 'warning'
                  ? 'border border-warning/30 bg-warning/10 text-warning hover:bg-warning/20'
                  : 'border border-border bg-muted text-foreground hover:bg-muted/80';"""
code = code.replace(old_pill, new_pill)

# Replace span
old_span = """{item.count > 0 && <span className="ml-2 rounded-full bg-background/20 px-2 py-0.5 text-xs">{item.count}</span>}"""
new_span = """{item.count > 0 && <span className="ml-2 rounded-full border border-current/20 px-2 py-0.5 text-xs tabular-nums">{item.count}</span>}"""
code = code.replace(old_span, new_span)

with open('apps/app/src/components/books-health-card.tsx', 'w', encoding='utf-8') as f:
    f.write(code)
