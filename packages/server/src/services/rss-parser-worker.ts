import { parentPort, workerData } from 'node:worker_threads';
import { parseFeed, type FeedParserWorkerData, type FeedParserWorkerResult } from './rss-parser.js';

if (!parentPort) throw new Error('rss-parser-worker runs only as a worker thread');
// Spawned only by parseFeedWithin, which builds this shape with `satisfies`;
// workerData is structured-cloned, so the cast is the boundary.
const { xml, base } = workerData as FeedParserWorkerData;

let result: FeedParserWorkerResult;
try {
  result = { feed: parseFeed(xml, base) };
} catch (err) {
  // The message is what the feed's owner reads beside the feed, as it always was.
  result = { error: err instanceof Error ? err.message : 'Feed could not be read' };
}
parentPort.postMessage(result);
