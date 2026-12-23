import "common"

struct MinterStorage {
    supply: coins
    admin: address
    content: cell
    walletCode: cell
}

struct (0x642b7d07) Mint {
    queryId: uint64
    to: address
    amount: coins
}

fun onInternalMessage(in: InMessage) {
    if (in.body.isEmpty()) {
        return;
    }
    val msg = Mint.fromSlice(in.body);
    var st = MinterStorage.fromCell(contract.getData());
    assert (in.senderAddress == st.admin) throw 73;
    st.supply += msg.amount;
    contract.setData(st.toCell());
    createMessage({
        bounce: BounceMode.NoBounce,
        value: 0,
        dest: walletDeploy(msg.to, contract.getAddress(), st.walletCode),
        body: InternalTransfer {
            queryId: msg.queryId,
            amount: msg.amount,
            from: null,
            responseAddress: st.admin,
            forwardAmount: 0,
            forwardPayload: createEmptySlice(),
        },
    }).send(SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE);
}

fun onBouncedMessage(_in: InMessageBounced) {
}

struct JettonData {
    supply: int
    mintable: bool
    admin: address
    content: cell
    walletCode: cell
}

get fun get_jetton_data(): JettonData {
    val st = MinterStorage.fromCell(contract.getData());
    return { supply: st.supply, mintable: true, admin: st.admin, content: st.content, walletCode: st.walletCode };
}

get fun get_wallet_address(owner: address): address {
    val st = MinterStorage.fromCell(contract.getData());
    return walletAddress(owner, contract.getAddress(), st.walletCode);
}
