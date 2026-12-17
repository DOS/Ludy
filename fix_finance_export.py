import re

path_index = 'modules/finance/src/index.ts'
with open(path_index, 'r') as f:
    index = f.read()

# I don't necessarily have to export it from index.ts if I register it in moduleDefinition. 
# But wait, where are commands registered?
