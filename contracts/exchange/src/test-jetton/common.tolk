// Minimal TEP-74 jetton. Only for automated tests and testnet, never for mainnet.

struct WalletStorage {
    balance: coins
    owner: address
    minter: address
    code: cell
}

struct (0x0f8a7ea5) Transfer {
    queryId: uint64
    amount: coins
    destination: address
    responseDestination: address?
    customPayload: cell?
    forwardAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x178d4519) InternalTransfer {
    queryId: uint64
    amount: coins
    from: address?
    responseAddress: address?
    forwardAmount: coins
    forwardPayload: RemainingBitsAndRefs
}

struct (0x7362d09c) Notification {
    queryId: uint64
    amount: coins
    sender: address?
    forwardPayload: RemainingBitsAndRefs
}

struct (0xd53276db) Excesses {
    queryId: uint64
}

fun walletDeploy(owner: address, minter: address, code: cell): AutoDeployAddress {
    return {
        stateInit: {
            code,
            data: WalletStorage { balance: 0, owner, minter, code }.toCell(),
        }
    };
}

fun walletAddress(owner: address, minter: address, code: cell): address {
    return walletDeploy(owner, minter, code).calculateAddress();
}
