"""Unit tests for exact Permit2 post-settle Transfer event verification."""

from __future__ import annotations

from dataclasses import dataclass

from x402.mechanisms.evm.exact.eip3009_utils import ERC20_TRANSFER_EVENT_TOPIC
from x402.mechanisms.evm.exact.permit2_utils import _transfer_event_mismatch
from x402.mechanisms.evm.types import (
    ExactPermit2Authorization,
    ExactPermit2Payload,
    ExactPermit2TokenPermissions,
    ExactPermit2Witness,
    UptoPermit2Authorization,
    UptoPermit2Payload,
    UptoPermit2Witness,
)
from x402.mechanisms.evm.upto.permit2_utils import _upto_transfer_event_mismatch

TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
OTHER_TOKEN = "0x0000000000000000000000000000000000000001"
PAYER = "0x1234567890123456789012345678901234567890"
RECEIVER = "0x0987654321098765432109876543210987654321"
ATTACKER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
SPENDER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"


def _payload() -> ExactPermit2Payload:
    return ExactPermit2Payload(
        permit2_authorization=ExactPermit2Authorization(
            from_address=PAYER,
            permitted=ExactPermit2TokenPermissions(token=TOKEN, amount="1000"),
            spender=SPENDER,
            nonce="1",
            deadline="9999999999",
            witness=ExactPermit2Witness(to=RECEIVER, valid_after="0"),
        ),
        signature="0xdeadbeef",
    )


def _addr_topic(address: str) -> str:
    return "0x" + "0" * 24 + address.lower().removeprefix("0x")


def _transfer_log(*, address: str, from_address: str, to: str, value: int) -> dict:
    return {
        "address": address,
        "topics": [
            ERC20_TRANSFER_EVENT_TOPIC,
            _addr_topic(from_address),
            _addr_topic(to),
        ],
        "data": "0x" + f"{value:064x}",
    }


@dataclass
class _Receipt:
    logs: list | None


def test_no_mismatch_when_expected_transfer_present():
    receipt = _Receipt(
        logs=[_transfer_log(address=TOKEN, from_address=PAYER, to=RECEIVER, value=1000)]
    )
    assert _transfer_event_mismatch(receipt, _payload()) is False


def test_mismatch_when_no_transfer_event():
    receipt = _Receipt(logs=[])
    assert _transfer_event_mismatch(receipt, _payload()) is True


def test_mismatch_when_deflationary_amount():
    receipt = _Receipt(
        logs=[_transfer_log(address=TOKEN, from_address=PAYER, to=RECEIVER, value=999)]
    )
    assert _transfer_event_mismatch(receipt, _payload()) is True


def test_mismatch_when_wrong_recipient():
    receipt = _Receipt(
        logs=[_transfer_log(address=TOKEN, from_address=PAYER, to=ATTACKER, value=1000)]
    )
    assert _transfer_event_mismatch(receipt, _payload()) is True


def test_mismatch_when_event_from_other_token():
    receipt = _Receipt(
        logs=[_transfer_log(address=OTHER_TOKEN, from_address=PAYER, to=RECEIVER, value=1000)]
    )
    assert _transfer_event_mismatch(receipt, _payload()) is True


def test_no_mismatch_when_logs_absent():
    receipt = _Receipt(logs=None)
    assert _transfer_event_mismatch(receipt, _payload()) is False


def _upto_payload() -> UptoPermit2Payload:
    return UptoPermit2Payload(
        permit2_authorization=UptoPermit2Authorization(
            from_address=PAYER,
            permitted=ExactPermit2TokenPermissions(token=TOKEN, amount="10000"),
            spender=SPENDER,
            nonce="1",
            deadline="9999999999",
            witness=UptoPermit2Witness(to=RECEIVER, facilitator=SPENDER, valid_after="0"),
        ),
        signature="0xdeadbeef",
    )


def test_upto_no_mismatch_at_settlement_amount():
    receipt = _Receipt(
        logs=[_transfer_log(address=TOKEN, from_address=PAYER, to=RECEIVER, value=600)]
    )
    assert _upto_transfer_event_mismatch(receipt, _upto_payload(), 600) is False


def test_upto_mismatch_when_event_is_permitted_max_not_settlement():
    receipt = _Receipt(
        logs=[_transfer_log(address=TOKEN, from_address=PAYER, to=RECEIVER, value=10000)]
    )
    assert _upto_transfer_event_mismatch(receipt, _upto_payload(), 600) is True


def test_upto_mismatch_when_no_transfer_event():
    receipt = _Receipt(logs=[])
    assert _upto_transfer_event_mismatch(receipt, _upto_payload(), 600) is True
