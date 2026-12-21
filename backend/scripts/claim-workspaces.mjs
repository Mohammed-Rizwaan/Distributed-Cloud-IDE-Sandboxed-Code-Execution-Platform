import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { connectDatabase, disconnectDatabase } from '../src/config/db.js';
import { User } from '../src/models/User.js';
import { Workspace } from '../src/models/Workspace.js';

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1].trim() : '';
}

const email = getArg('--email').toLowerCase();
if (!email) {
  console.error('Usage: npm --prefix backend run claim-workspaces -- --email <your-registered-email>');
  process.exit(1);
}

await connectDatabase();

try {
  const user = await User.findOne({ email }).lean();
  if (!user) {
    console.error(`No registered user found with email "${email}". Register in the UI first, then re-run.`);
    process.exitCode = 1;
  } else {
    const legacy = await Workspace.find({ ownerId: 'default-user' })
      .select('_id name templateSlug createdAt')
      .lean();

    if (legacy.length === 0) {
      console.log('No unassigned (default-user) workspaces found. Nothing to change.');
    } else {
      console.log(`Found ${legacy.length} unassigned workspace(s) to assign to ${user.name} <${user.email}>:`);
      for (const ws of legacy) {
        console.log(`  - ${ws._id} | ${ws.name} (${ws.templateSlug}) | created ${new Date(ws.createdAt).toISOString()}`);
      }

      const rl = readline.createInterface({ input, output });
      const answer = (await rl.question(`\nAssign these ${legacy.length} workspace(s) to ${user.email}? Type "yes" to confirm: `)).trim();
      rl.close();

      if (answer.toLowerCase() !== 'yes') {
        console.log('Cancelled. No changes made.');
      } else {
        const res = await Workspace.updateMany(
          { ownerId: 'default-user' },
          { $set: { ownerId: String(user._id) } }
        );
        console.log(`Assigned ${res.modifiedCount} workspace(s) to ${user.email}. Nothing was deleted.`);
      }
    }
  }
} finally {
  await disconnectDatabase();
}
