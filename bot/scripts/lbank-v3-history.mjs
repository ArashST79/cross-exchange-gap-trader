const [kind, rawSymbol] = process.argv.slice(2);
if (!['fills', 'orders'].includes(kind) || !rawSymbol) {
  console.error('Usage: npm run lbank:v3-history -- fills|orders SYMBOL');
  process.exitCode = 1;
} else {
  process.env.CDP_PORT ||= '18800';
  const { readNewEngineExecutionHistory } = await import('../src/lbank/v3-browser-history.mjs');
  const symbol = rawSymbol.toUpperCase();
  const fields = kind === 'fills' ? ['symbol', 'orderId', 'execId', 'side', 'execPrice', 'execQty', 'execTime'] :
    ['symbol', 'orderId', 'side', 'orderStatus', 'orderQty', 'cumExecQty', 'avgPrice'];
  try {
    const rows = await readNewEngineExecutionHistory(kind, {
      onReady: () => console.error(`Open or refresh the ${kind === 'fills' ? 'trade' : 'order'} history for ${symbol} in the LBank tab.`),
    });
    const matches = rows.filter(row => row.symbol?.toUpperCase() === symbol);
    console.log(JSON.stringify({ symbol, kind, rowsOnPage: rows.length,
      matches: matches.map(row => Object.fromEntries(fields.filter(key => key in row).map(key => [key, row[key]]))) }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
