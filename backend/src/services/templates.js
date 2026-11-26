/**
 * Built-in execution environment templates seeded on startup.
 * Each template defines its runtime, container image, cgroup limits, and starter files.
 */
export const DEFAULT_TEMPLATES = [
  {
    slug: 'node-22',
    name: 'Node.js 22 LTS',
    description: 'Modern ESM JavaScript & Node.js runtime with isolated sandbox execution.',
    runtime: 'node',
    dockerImage: 'node:22-alpine',
    defaultCommand: 'node src/index.js',
    resourceLimits: {
      memoryMb: 256,
      cpuQuota: 50000,
      pidsLimit: 64,
      networkDisabled: true,
    },
    starterFiles: [
      {
        path: '/package.json',
        language: 'json',
        content: JSON.stringify(
          {
            name: 'sandbox-node-app',
            version: '1.0.0',
            type: 'module',
            scripts: { start: 'node src/index.js' },
          },
          null,
          2
        ),
      },
      {
        path: '/src/index.js',
        language: 'javascript',
        content: `import { greet } from './utils.js';\n\nconsole.log(greet('Cloud IDE'));\nconsole.log('Node version:', process.version);\n`,
      },
      {
        path: '/src/utils.js',
        language: 'javascript',
        content: `export function greet(target) {\n  return \`Hello from \${target}!\`;\n}\n`,
      },
      {
        path: '/README.md',
        language: 'markdown',
        content: `# Node.js 22 Sandbox\n\nEdit \`/src/index.js\` and click **Run** to execute in an isolated environment.\n`,
      },
    ],
  },
  {
    slug: 'python-312',
    name: 'Python 3.12',
    description: 'Lightweight Python 3.12 runtime for scripts, algorithms, and data processing.',
    runtime: 'python',
    dockerImage: 'python:3.12-alpine',
    defaultCommand: 'python3 main.py',
    resourceLimits: {
      memoryMb: 256,
      cpuQuota: 50000,
      pidsLimit: 64,
      networkDisabled: true,
    },
    starterFiles: [
      {
        path: '/main.py',
        language: 'python',
        content: `def fibonacci(n: int) -> list[int]:\n    seq = [0, 1]\n    for _ in range(2, n):\n        seq.append(seq[-1] + seq[-2])\n    return seq[:n]\n\nif __name__ == "__main__":\n    print("Fibonacci(8):", fibonacci(8))\n`,
      },
      {
        path: '/README.md',
        language: 'markdown',
        content: `# Python 3.12 Sandbox\n\nEdit \`/main.py\` and run your script inside the isolated container.\n`,
      },
    ],
  },
  {
    slug: 'cpp-gcc',
    name: 'C++17 (GCC)',
    description: 'Compiled C++17 sandbox with g++ for systems & competitive programming.',
    runtime: 'cpp',
    dockerImage: 'gcc:14-bookworm',
    defaultCommand: 'g++ -std=c++17 -O2 main.cpp -o main && ./main',
    resourceLimits: {
      memoryMb: 512,
      cpuQuota: 75000,
      pidsLimit: 64,
      networkDisabled: true,
    },
    starterFiles: [
      {
        path: '/main.cpp',
        language: 'cpp',
        content: `#include <iostream>\n#include <vector>\n\nint main() {\n    std::vector<int> nums = {1, 2, 3, 4, 5};\n    int sum = 0;\n    for (int n : nums) sum += n;\n    std::cout << "Sum = " << sum << std::endl;\n    return 0;\n}\n`,
      },
    ],
  },
  {
    slug: 'bash-alpine',
    name: 'Alpine Linux Shell',
    description: 'Minimal POSIX shell environment for scripting and container diagnostics.',
    runtime: 'bash',
    dockerImage: 'alpine:3.20',
    defaultCommand: 'sh script.sh',
    resourceLimits: {
      memoryMb: 128,
      cpuQuota: 25000,
      pidsLimit: 32,
      networkDisabled: true,
    },
    starterFiles: [
      {
        path: '/script.sh',
        language: 'shell',
        content: `#!/bin/sh\necho "Sandbox hostname: $(hostname)"\nuname -a\n`,
      },
    ],
  },
];
