// Opens Kira's task browser as a visible window on this computer so you can
// sign in to the websites Kira should be able to use for you (Google, shops,
// portals). Close the window when you are done; tasks then reuse those logins
// in the background.
//
//   npm run browser:login                       → Google sign-in
//   npm run browser:login -- https://amazon.in  → any other site
import { openForSignIn } from '../node-agent/browser.js';

const url = process.argv[2] || 'https://accounts.google.com/';
console.log(`Opening the task browser at ${url}\nSign in, then quit that browser (close its window) to finish.`);
try {
  await openForSignIn(url);
  console.log('Saved. Kira\'s tasks on this computer will use these logins.');
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
