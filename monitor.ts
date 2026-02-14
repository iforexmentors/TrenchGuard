import Client, { CommitmentLevel, SubscribeRequest, SubscribeUpdate } from "@triton-one/yellowstone-grpc";
import { Connection, PublicKey } from "@solana/web3.js";
import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const CREATE_DISCRIMINATOR = Buffer.from([24, 30, 200, 40, 5, 28, 7, 119]);

const connection = new Connection(process.env.RPC_ENDPOINT!);
const seenMints = new Set<string>();

interface TokenInfo {
  mint: string;
  name: string;
  symbol: string;
  uri: string;
  creator: string;
  tx: string;
}

function decodeCreateInstruction(data: Buffer): TokenInfo | null {
  if (!data.slice(0, 8).equals(CREATE_DISCRIMINATOR)) return null;

  let offset = 8;

  // name (u32 len + string)
  const nameLen = data.readUInt32LE(offset); offset += 4;
  const name = data.toString("utf8", offset, offset + nameLen); offset += nameLen;

  // symbol
  const symbolLen = data.readUInt32LE(offset); offset += 4;
  const symbol = data.toString("utf8", offset, offset + symbolLen); offset += symbolLen;

  // uri
  const uriLen = data.readUInt32LE(offset); offset += 4;
  const uri = data.toString("utf8", offset, offset + uriLen); offset += uriLen;

  // creator (32 bytes)
  const creator = new PublicKey(data.slice(offset, offset + 32)).toBase58();

  return { mint: "", name, symbol, uri, creator, tx: "" }; // mint filled later
}

async function getMintAuthority(mint: string): Promise<boolean> {
  try {
    const info = await connection.getParsedAccountInfo(new PublicKey(mint));
    const mintInfo = (info.value?.data as any)?.parsed?.info;
    return mintInfo?.mintAuthority === null; // true = revoked
  } catch { return false; }
}

function calculateScore(token: TokenInfo, mintAuthorityRevoked: boolean): number {
  let score = 40; // base for any Pump.fun create

  if (token.name.length > 4 && !token.name.toLowerCase().includes("test")) score += 15;
  if (token.symbol.length > 2) score += 10;
  if (token.uri.startsWith("https") || token.uri.startsWith("ipfs")) score += 15;
  if (mintAuthorityRevoked) score += 25; // strong rug-protection signal
  if (token.name.length + token.symbol.length > 12) score += 10; // decent branding

  return Math.min(100, score);
}

async function sendTelegram(token: TokenInfo, score: number) {
  const text = `
🚨 HIGH-CONFIDENCE PUMP.FUN LAUNCH
Score: ${score}/100

Name: ${token.name}
Symbol: ${token.symbol}
Mint: ${token.mint}
Creator: ${token.creator}
Tx: https://solscan.io/tx/${token.tx}
Dexscreener: https://dexscreener.com/solana/${token.mint}
  `.trim();

  await axios.post(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    chat_id: process.env.TELEGRAM_CHAT_ID,
    text,
    parse_mode: "HTML"
  });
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
        accountRequired: [PUMP_PROGRAM.toBase58()],
      },
    },
  };

  stream.write(request);
  console.log("🚀 TrenchMVP listening for new Pump.fun launches...");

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

    const mintIndex = createIx.accounts[0]; // first account in IDL is mint
    const mint = new PublicKey(msg.accountKeys[mintIndex]).toBase58();

    if (seenMints.has(mint)) return;
    seenMints.add(mint);

    const mintAuthorityRevoked = await getMintAuthority(mint);
    const score = calculateScore({ ...decoded, mint }, mintAuthorityRevoked);

    console.log(`[${new Date().toISOString()}] New launch → ${decoded.name} (${decoded.symbol}) | Score ${score}`);

    if (score >= 75) {
      await sendTelegram({ ...decoded, mint, tx: Buffer.from(tx.signature).toString("base58") }, score);
    }
  });

  stream.on("error", (err) => console.error("Stream error:", err));
}

main().catch(console.error);
