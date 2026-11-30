// pm2 config. Start from the repo root: `pm2 start ecosystem.config.cjs --only saathi-server`
// Env comes from server/.env (gitignored), loaded by the app at boot.
module.exports = {
  apps: [
    {
      name: 'saathi-server',
      cwd: './server',
      script: 'dist/index.js',
      exec_mode: 'fork',
      instances: 1,
      max_memory_restart: '300M',
      kill_timeout: 15000, // graceful shutdown waits up to 12 s for the in-flight job
      env: { NODE_ENV: 'production', PORT: '3100', HOST: '127.0.0.1' },
    },
    // Disabled until the web shell is wanted:
    // {
    //   name: 'saathi-web',
    //   cwd: './web',
    //   script: 'node_modules/next/dist/bin/next',
    //   args: 'start -H 127.0.0.1 -p 3101',
    //   exec_mode: 'fork',
    //   instances: 1,
    //   max_memory_restart: '300M',
    //   env: { NODE_ENV: 'production' },
    // },
  ],
};
