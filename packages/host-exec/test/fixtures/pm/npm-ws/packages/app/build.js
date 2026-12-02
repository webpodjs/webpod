const { greet } = require('@ws/lib');
require('fs').writeFileSync('out.txt', greet('app') + '\n');
console.log('app built:', greet('app'), require('fs').realpathSync(require.resolve('@ws/lib')).replace(/^.*\/packages\//, 'packages/'));
