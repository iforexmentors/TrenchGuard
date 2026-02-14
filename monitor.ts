import Client, { CommitmentLevel, SubscribeRequest, SubscribeUpdate } from "@triton-one/yellowstone-grpc";
import { Connection, PublicKey } from "@solana/web3.js";
import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const CREATE_DISCRIMINATOR = Buffer.from([24, 30, 200, 40, 5, 28, 7, 119]);

const connection = new Connection(process.env.RPC_ENDPOINT!);
const seenMints = new Set<string>();

// === SMART WALLETS (seed from GMGN ranks / public leaderboards - expand this list!) ===
const SMART_WALLETS = new Set([
  "H72yLkhTnoBfhBTXXaj1RBXuirm8s8G5fcVh2XpQLggM",  // example high-PnL sniper
  "DC99...example",  // replace with real ones from gmgn.ai/rank
  "J3bj...example",
  // Add 5-20 more from https://gmgn.ai/rank or Dune queries
  // Format: full base58 addresses
]);

const BIRDEYE_HEADERS = {
  "accept": "application/json",
  "x-chain": "solana"
};

interface TokenInfo {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  creator: string;
  tx: string;
  price?: number;
  marketCap?: number;
  liquidity?: number;
}

function decodeCreateInstruction(data: Buffer): TokenInfo | null {
  if (!data.slice(0, 8).equals(CREATE_DISCRIMINATOR)) return null;

  let offset = 8;
  const nameLen = data.readUInt32LE(offset); offset += 4;
  const name = data.toString("utf8", offset, offset + nameLen); offset += nameLen;

  const symbolLen = data.readUInt32LE(offset); offset += 4;
  const symbol = data.toString("utf8", offset, offset + symbolLen); offset += symbolLen;

  const uriLen = data.readUInt32LE(offset); offset += 4;
  const uri = data.toString("utf8", offset, offset + uriLen); offset += uriLen;

  const creator = new PublicKey(data.slice(offset, offset + 32)).toBase58();

  return { mint: "", name, symbol, uri, creator, tx: "" };
}

async function getMintAuthority(mint: string): Promise<boolean> {
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint));
    const mintInfo = (info.value?.data as any)?.parsed?.info;
    return mintInfo?.mintAuthority === null;
  } catch { return false; }
}

async function getBirdeyeData(mint: string): Promise<Partial<TokenInfo>> {
  try {
    const url = `https://public-api.birdeye.so/defi/token_overview?address=${mint}`;
    const res = await axios.get(url, { headers: BIRDEYE_HEADERS, timeout: 5000 });
    if (!res.data.success) return {};
    const d = res.data.data;
    return {
      price: d.price,
      marketCap: d.marketCap,
      liquidity: d.liquidity
    };
  } catch (err) {
    console.log(`Birdeye fetch fail for ${mint}:`, err.message);
    return {};
  }
}

function calculateScore(token: TokenInfo, mintAuthorityRevoked: boolean, birdeye: Partial<TokenInfo>): number {
  let score = 40;

  if (token.name.length > 4 && !token.name.toLowerCase().includes("test")) score += 15;
  if (token.symbol.length > 2) score += 10;
  if (token.uri.startsWith("https") || token.uri.startsWith("ipfs")) score += 15;
  if (mintAuthorityRevoked) score += 25;

  // Smart wallet boost
  if (SMART_WALLETS.has(token.creator)) {
    score += 30;  // creator is known smart → huge signal
    console.log(`Smart creator hit: ${token.creator}`);
  }

  // Early MC filter bonus (low MC = higher trench alpha)
  if (birdeye.marketCap && birdeye.marketCap < 100000) score += 15;  // under $100k MC

  return Math.min(100, score);
}

async function sendTelegram(token: TokenInfo, score: number, birdeye: Partial<TokenInfo>) {
  const mcStr = birdeye.marketCap ? `MC: $${(birdeye.marketCap / 1e6).toFixed(2)}M` : "MC: fetching...";
  const priceStr = birdeye.price ? `Price: $${birdeye.price.toFixed(6)}` : "";

  const text = `
🚨 HIGH-CONFIDENCE PUMP.FUN LAUNCH (Score: ${score}/100)

Name: ${token.name} (${token.symbol})
Mint: ${token.mint}
Creator: ${token.creator}
${priceStr}
${mcStr}
Liquidity: ${birdeye.liquidity ? `$${birdeye.liquidity.toLocaleString()}` : "N/A"}

Tx: https://solscan.io/tx/${token.tx}
Dexscreener: https://dexscreener.com/solana/${token.mint}
  `.trim();

  try {
    await axios.post(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      chat_id: process.env.TELEGRAM_CHAT_ID,
      text,
      parse_mode: "HTML"
    });
  } catch (err) {
    console.error("Telegram send fail:", err);
  }
}

async function main() {
  const client = new Client(
    process.env.YELLOWSTONE_ENDPOINT!,
    process.env.YELLOWSTONE_TOKEN!,
    {}
  );

  const stream = await client.subscribe();

  const request: SubscribeRequest = {
    commitment: CommitmentLevel.CONFIRMED,
    transactions: {
      pumpCreate: {
        vote: false,
        failed: false,
        accountInclude: [PUMP_PROGRAM.toBase58()],
      },
    },
  };

  stream.write(request);
  console.log("🚀 TrenchMVP v2 listening — with Birdeye MC + smart wallet filter...");

  stream.on("data", async (data: SubscribeUpdate) => {
    if (!data.transaction) return;

    const tx = data.transaction.transaction;
    const msg = tx.transaction.message;
    if (!msg) return;

    const createIx = msg.instructions.find((ix: any) =>
      Buffer.from(ix.data).slice(0, 8).equals(CREATE_DISCRIMINATOR)
    );

    if (!createIx) return;

    const decoded = decodeCreateInstruction(Buffer.from(createIx.data));
    if (!decoded) return;

    const mintIndex = createIx.accounts[0]; // mint usually first in create ix
    const mint = new PublicKey(msg.accountKeys[mintIndex]).toBase58();

    if (seenMints.has(mint)) return;
    seenMints.add(mint);

    const [mintAuthorityRevoked, birdeyeData] = await Promise.all([
      getMintAuthority(mint),
      getBirdeyeData(mint)
    ]);

    const fullToken = { ...decoded, mint, tx: Buffer.from(tx.signature).toString("base58") };
    const score = calculateScore(fullToken, mintAuthorityRevoked, birdeyeData);

    console.log(`[${new Date().toISOString()}] ${decoded.name} (${decoded.symbol}) | Score ${score} | MC ${birdeyeData.marketCap || "N/A"}`);

    if (score >= 75) {
      await sendTelegram(fullToken, score, birdeyeData);
    }
  });

  stream.on("error", (err) => console.error("Stream error:", err));
}

main().catch(console.error);
