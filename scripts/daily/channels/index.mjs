// Every publisher, one module each. Order: article channels first, then social posts.
import devto from "./devto.mjs";
import hashnode from "./hashnode.mjs";
import qiita from "./qiita.mjs";
import hatena from "./hatena.mjs";
import cnblogs from "./cnblogs.mjs";
import bluesky from "./bluesky.mjs";
import mastodon from "./mastodon.mjs";
import x from "./x.mjs";
import threads from "./threads.mjs";
import linkedin from "./linkedin.mjs";

export const CHANNELS = [devto, hashnode, qiita, hatena, cnblogs, bluesky, mastodon, x, threads, linkedin];
