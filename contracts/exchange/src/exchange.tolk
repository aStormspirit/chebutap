// Fixed-rate exchange: USDT <-> project token (FDFI).
// The contract holds both jettons. A player sends one of them with a "swap" payload and gets the other
// one back at the rate set by the owner. Whatever cannot be swapped is returned to the player.
// Rates are quoted in the smallest token units per 1 USDT (1 USDT = 10^6 units).

const ONE_USDT = 1000000
// Enough for this contract plus one jetton transfer to a wallet that is not deployed yet.
const MIN_SWAP_VALUE = grams("0.08")
// Kept on the contract to pay for storage.
const MIN_BALANCE = grams("0.05")
// Marks transfers of jettons that are not in the reserve: refunds and withdrawals above it. If such a transfer
// bounces, the reserve must not grow: these jettons were never counted and may already be withdrawn.
const UNTRACKED_QUERY_ID = 0xFFFFFFFFFFFFFFFF

const ERR_NOT_OWNER = 401
const ERR_UNKNOWN_JETTON = 402
const ERR_BAD_RATES = 403
const ERR_ALREADY_SET = 404
const ERR_NOT_SET = 405
const ERR_RESERVE = 406
const ERR_BAD_QUERY_ID = 407
const ERR_BAD_WALLETS = 408
const ERR_UNKNOWN_OP = 0xFFFF

struct Masters {
    usdt: address
    token: address
}

// Jetton wallets of this contract.
struct Wallets {
    usdt: address
    token: address
}

struct Storage {
    owner: address
    paused: bool
    buyRate: uint128    // token units the player gets for 1 USDT
    sellRate: uint128   // token units the player pays for 1 USDT, never less than buyRate
    maxUsdt: coins      // limit for one swap, in USDT units
    reserveUsdt: coins
    reserveToken: coins
    masters: Cell<Masters>
    // Depend on the address of this contract, so they are unknown until deploy. Set exactly once by the owner.
    wallets: Cell<Wallets>?
}

fun Storage.load(): Storage {
    return Storage.fromCell(contract.getData());
}

fun Storage.save(self) {
    contract.setData(self.toCell());
}

fun Storage.loadWallets(self): Wallets {
    assert (self.wallets != null) throw ERR_NOT_SET;
    return self.wallets.load();
}

// ---- Jetton messages (TEP-74)

struct (0x0f8a7ea5) JettonTransfer {
    queryId: uint64
    amount: coins
    destination: address
    responseDestination: address
    customPayload: cell?
    forwardAmount: coins
    forwardPayloadInRef: bool
}

struct (0x7362d09c) JettonNotification {
    queryId: uint64
    amount: coins
    sender: address
    forwardPayload: RemainingBitsAndRefs
}

struct (0xd53276db) JettonExcesses {
    queryId: uint64
}

// ---- Payloads the exchange understands inside JettonNotification

const PAYLOAD_SWAP = 0x53574150      // + minOut: uint128
const PAYLOAD_DEPOSIT = 0x4445504f   // owner tops up the reserve

// ---- Owner messages

struct (0x45580001) SetWallets {
    queryId: uint64
    usdtWallet: address
    tokenWallet: address
}

struct (0x45580002) SetTerms {
    queryId: uint64
    buyRate: uint128
    sellRate: uint128
    maxUsdt: coins
}

struct (0x45580003) SetPaused {
    queryId: uint64
    paused: bool
}

// Up to the tracked reserve it is a normal withdrawal. A larger amount is allowed only on pause and resets
// the reserve to zero: this is how jettons that arrived without a notification can be taken back.
struct (0x45580004) Withdraw {
    queryId: uint64
    isUsdt: bool
    amount: coins
    to: address
}

struct (0x45580005) WithdrawGrams {
    queryId: uint64
    amount: coins
    to: address
}

type AllowedMessage =
    | JettonNotification
    | JettonExcesses
    | SetWallets
    | SetTerms
    | SetPaused
    | Withdraw
    | WithdrawGrams

fun checkTerms(buyRate: int, sellRate: int) {
    assert (buyRate > 0 && sellRate >= buyRate) throw ERR_BAD_RATES;
}

fun sendJettons(jettonWallet: address, queryId: uint64, amount: coins, to: address) {
    val msg = createMessage({
        bounce: BounceMode.Only256BitsOfBody,
        value: 0,
        dest: jettonWallet,
        body: JettonTransfer {
            queryId,
            amount,
            destination: to,
            responseDestination: to,
            customPayload: null,
            forwardAmount: 0,
            forwardPayloadInRef: false,
        },
    });
    msg.send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
}

// Never throws on a malformed payload: the jettons are already here, so the caller has to refund them.
fun readPayload(raw: slice): (int, int) {
    var payload = raw;
    if (payload.isEndOfBits()) {
        return (0, 0);
    }
    if (payload.loadBool()) {
        if (payload.isEndOfRefs()) {
            return (0, 0);
        }
        payload = payload.loadRef().beginParse();
    }
    val bits = payload.remainingBitsCount();
    val op = bits >= 32 ? payload.loadUint(32) : 0;
    if (op == PAYLOAD_DEPOSIT && bits == 32) {
        return (op, 0);
    }
    if (op == PAYLOAD_SWAP && bits == 160) {
        return (op, payload.loadUint(128));
    }
    return (0, 0);
}

fun handleJettons(sender: address, value: coins, msg: JettonNotification) {
    var st = Storage.load();
    val wallets = st.loadWallets();
    val isUsdt = sender == wallets.usdt;
    assert (isUsdt || sender == wallets.token) throw ERR_UNKNOWN_JETTON;

    val (op, minOut) = readPayload(msg.forwardPayload);

    if (op == PAYLOAD_DEPOSIT && msg.sender == st.owner) {
        if (isUsdt) {
            st.reserveUsdt += msg.amount;
        } else {
            st.reserveToken += msg.amount;
        }
        st.save();
        return;
    }

    if (op == PAYLOAD_SWAP && !st.paused && value >= MIN_SWAP_VALUE) {
        // Rounding is always in favour of the reserve.
        val out: int = isUsdt
            ? mulDivFloor(msg.amount, st.buyRate, ONE_USDT)
            : mulDivFloor(msg.amount, ONE_USDT, st.sellRate);
        val usdtAmount: int = isUsdt ? msg.amount as int : out;
        val reserve = isUsdt ? st.reserveToken : st.reserveUsdt;

        if (out > 0 && out >= minOut && out <= reserve && usdtAmount <= st.maxUsdt) {
            val outCoins = out as coins;
            if (isUsdt) {
                st.reserveUsdt += msg.amount;
                st.reserveToken -= outCoins;
            } else {
                st.reserveToken += msg.amount;
                st.reserveUsdt -= outCoins;
            }
            st.save();
            sendJettons(isUsdt ? wallets.token : wallets.usdt, msg.queryId, outCoins, msg.sender);
            return;
        }
    }

    sendJettons(sender, UNTRACKED_QUERY_ID, msg.amount, msg.sender);
}

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) {
        return;     // plain top-up for storage fees
    }

    val msg = lazy AllowedMessage.fromSlice(in.body);
    match (msg) {
        JettonNotification => handleJettons(in.senderAddress, in.valueCoins, msg),

        JettonExcesses => {}

        SetWallets => {
            var st = Storage.load();
            assert (in.senderAddress == st.owner) throw ERR_NOT_OWNER;
            assert (st.wallets == null) throw ERR_ALREADY_SET;
            assert (msg.usdtWallet != msg.tokenWallet) throw ERR_BAD_WALLETS;
            st.wallets = Wallets { usdt: msg.usdtWallet, token: msg.tokenWallet }.toCell();
            st.save();
        }

        SetTerms => {
            var st = Storage.load();
            assert (in.senderAddress == st.owner) throw ERR_NOT_OWNER;
            checkTerms(msg.buyRate, msg.sellRate);
            st.buyRate = msg.buyRate;
            st.sellRate = msg.sellRate;
            st.maxUsdt = msg.maxUsdt;
            st.save();
        }

        SetPaused => {
            var st = Storage.load();
            assert (in.senderAddress == st.owner) throw ERR_NOT_OWNER;
            if (!msg.paused) {
                assert (st.wallets != null) throw ERR_NOT_SET;
                checkTerms(st.buyRate, st.sellRate);
            }
            st.paused = msg.paused;
            st.save();
        }

        Withdraw => {
            var st = Storage.load();
            assert (in.senderAddress == st.owner) throw ERR_NOT_OWNER;
            assert (msg.queryId != UNTRACKED_QUERY_ID) throw ERR_BAD_QUERY_ID;
            val wallets = st.loadWallets();

            val reserve = msg.isUsdt ? st.reserveUsdt : st.reserveToken;
            val tracked = msg.amount <= reserve;
            assert (tracked || st.paused) throw ERR_RESERVE;
            val left: coins = tracked ? reserve - msg.amount : 0;
            if (msg.isUsdt) {
                st.reserveUsdt = left;
            } else {
                st.reserveToken = left;
            }
            st.save();
            sendJettons(msg.isUsdt ? wallets.usdt : wallets.token, tracked ? msg.queryId : UNTRACKED_QUERY_ID, msg.amount, msg.to);
        }

        WithdrawGrams => {
            val st = Storage.load();
            assert (in.senderAddress == st.owner) throw ERR_NOT_OWNER;
            assert (contract.getOriginalBalance() >= msg.amount + MIN_BALANCE) throw ERR_RESERVE;
            val out = createMessage({
                bounce: BounceMode.NoBounce,
                value: msg.amount,
                dest: msg.to,
            });
            out.send(SEND_MODE_REGULAR);
        }

        else => throw ERR_UNKNOWN_OP
    }
}

// Our jetton wallet refused a transfer, so these jettons are still on the contract: count them again.
fun onBouncedMessage(in: InMessageBounced) {
    in.bouncedBody.skipBouncedPrefix();
    if (in.bouncedBody.loadUint(32) != 0x0f8a7ea5) {
        return;
    }
    val queryId = in.bouncedBody.loadUint(64);
    val amount = in.bouncedBody.loadCoins();
    if (queryId == UNTRACKED_QUERY_ID) {
        return;
    }

    var st = Storage.load();
    val wallets = st.loadWallets();
    if (in.senderAddress == wallets.usdt) {
        st.reserveUsdt += amount;
    } else if (in.senderAddress == wallets.token) {
        st.reserveToken += amount;
    } else {
        return;
    }
    st.save();
}

// ---- Get methods

struct ExchangeState {
    paused: bool
    buyRate: int
    sellRate: int
    maxUsdt: int
    reserveUsdt: int
    reserveToken: int
}

get fun get_exchange_state(): ExchangeState {
    val st = Storage.load();
    return {
        paused: st.paused,
        buyRate: st.buyRate,
        sellRate: st.sellRate,
        maxUsdt: st.maxUsdt,
        reserveUsdt: st.reserveUsdt,
        reserveToken: st.reserveToken,
    };
}

struct ExchangeConfig {
    owner: address
    usdtMaster: address
    tokenMaster: address
    usdtWallet: address?
    tokenWallet: address?
}

get fun get_exchange_config(): ExchangeConfig {
    val st = Storage.load();
    val masters = st.masters.load();
    val wallets = st.wallets == null ? null : st.wallets.load();
    return {
        owner: st.owner,
        usdtMaster: masters.usdt,
        tokenMaster: masters.token,
        usdtWallet: wallets == null ? null : wallets.usdt,
        tokenWallet: wallets == null ? null : wallets.token,
    };
}
