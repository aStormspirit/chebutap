import "common"

type WalletMessage = Transfer | InternalTransfer | Excesses

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) {
        return;
    }
    var st = WalletStorage.fromCell(contract.getData());
    val msg = lazy WalletMessage.fromSlice(in.body);
    match (msg) {
        Transfer => {
            assert (in.senderAddress == st.owner) throw 705;
            assert (msg.amount <= st.balance) throw 706;
            assert (in.valueCoins > msg.forwardAmount + grams("0.03")) throw 709;
            st.balance -= msg.amount;
            contract.setData(st.toCell());
            createMessage({
                bounce: BounceMode.Only256BitsOfBody,
                value: 0,
                dest: walletDeploy(msg.destination, st.minter, st.code),
                body: InternalTransfer {
                    queryId: msg.queryId,
                    amount: msg.amount,
                    from: st.owner,
                    responseAddress: msg.responseDestination,
                    forwardAmount: msg.forwardAmount,
                    forwardPayload: msg.forwardPayload,
                },
            }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
        }

        InternalTransfer => {
            if (in.senderAddress != st.minter) {
                assert (msg.from != null) throw 707;
                assert (in.senderAddress == walletAddress(msg.from, st.minter, st.code)) throw 707;
            }
            st.balance += msg.amount;
            contract.setData(st.toCell());
            if (msg.forwardAmount > 0) {
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: msg.forwardAmount,
                    dest: st.owner,
                    body: Notification {
                        queryId: msg.queryId,
                        amount: msg.amount,
                        sender: msg.from,
                        forwardPayload: msg.forwardPayload,
                    },
                }).send(SEND_MODE_PAY_FEES_SEPARATELY);
            }
            if (msg.responseAddress != null) {
                reserveGramsOnBalance(grams("0.01"), RESERVE_MODE_AT_MOST);
                createMessage({
                    bounce: BounceMode.NoBounce,
                    value: 0,
                    dest: msg.responseAddress,
                    body: Excesses { queryId: msg.queryId },
                }).send(SEND_MODE_CARRY_ALL_BALANCE | SEND_MODE_IGNORE_ERRORS);
            }
        }

        Excesses => {}

        else => throw 0xFFFF
    }
}

fun onBouncedMessage(in: InMessageBounced) {
    in.bouncedBody.skipBouncedPrefix();
    if (in.bouncedBody.loadUint(32) != 0x178d4519) {
        return;
    }
    in.bouncedBody.skipBits(64);
    var st = WalletStorage.fromCell(contract.getData());
    st.balance += in.bouncedBody.loadCoins();
    contract.setData(st.toCell());
}

struct WalletData {
    balance: int
    owner: address
    minter: address
    code: cell
}

get fun get_wallet_data(): WalletData {
    val st = WalletStorage.fromCell(contract.getData());
    return { balance: st.balance, owner: st.owner, minter: st.minter, code: st.code };
}
