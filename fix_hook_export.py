import re

path_kernel = 'apps/kernel/src/kernel.ts'
with open(path_kernel, 'r') as f:
    kernel = f.read()

if 'export * from \'./payment-collection-hook.ts\';' not in kernel:
    with open(path_kernel, 'a') as f:
        f.write("\nexport * from './payment-collection-hook.ts';\n")

