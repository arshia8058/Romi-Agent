// Example Romi-Agent plugin. Copy this folder to $ROMI_HOME/plugins/hello
// then enable it in Telegram: /plugins enable hello
module.exports = {
  tools: [{
    name: 'greet',
    description: 'Return a greeting',
    parameters: { type: 'object', properties: { who: { type: 'string' } } },
    run: async (args) => 'Hello, ' + (args.who || 'world') + '! (from hello plugin)',
  }],
};
