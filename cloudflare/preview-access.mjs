// Local, fictional-data preview of Settings > Access. No API or database is used.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const server = createServer(async (request, response) => {
  if (request.url?.startsWith('/?accessPreview=1')) {
    const html = await readFile(new URL('../server/public/index.html', import.meta.url));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(html);
    return;
  }
  response.writeHead(404);
  response.end();
});
server.listen(8088, '127.0.0.1', () => {
  process.stdout.write('Fictional Access preview: http://127.0.0.1:8088/?accessPreview=1\n');
});
