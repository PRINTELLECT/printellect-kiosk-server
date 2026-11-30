module.exports = {
  apps: [
    {
      name: 'printellect-printer-poller',
      script: './pollPrinters.js',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
