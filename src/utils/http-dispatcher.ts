import { Agent, setGlobalDispatcher } from 'undici';

/*
 * Open a fresh connection for every HTTP request instead of reusing idle keep-alive sockets.
 *
 * Loading the budget runs synchronous SQLite work that can block the event loop for longer than
 * the Actual server's 5 s keep-alive timeout. The server closes the idle socket meanwhile, but
 * Node does not notice until the event loop runs again, so the next request (the sync after
 * download) is written to a dead socket and fails with "other side closed" (network-failure).
 * Requests here are few and local, so a new connection each time costs nothing noticeable.
 *
 * setGlobalDispatcher from the undici package also governs Node's built-in fetch, which
 * @actual-app/api and the AI SDK use.
 */
setGlobalDispatcher(new Agent({ pipelining: 0 }));
