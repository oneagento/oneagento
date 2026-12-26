"""Writes envelopes.json: real LangChain `messages_to_dict` envelopes, as Python AgentO stores
them in engine.db `lc_json` (ADR 0028). Run with a Python AgentO venv:

    PYTHONDONTWRITEBYTECODE=1 <python-agento>/.venv/bin/python -I make-envelopes.py > envelopes.json
"""
import json

import langchain_core
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage, messages_to_dict


def env(m):
    return json.loads(json.dumps(messages_to_dict([m])[0], default=str, ensure_ascii=False))


tool_ai = AIMessage(
    content=[{"type": "text", "text": "Let me check."}, {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a.txt"}}],
    tool_calls=[{"name": "read_file", "args": {"path": "a.txt"}, "id": "toolu_1", "type": "tool_call"}],
    id="m-tool-call",
    response_metadata={"model_name": "claude-x", "model_provider": "anthropic", "provider_message_id": "msg_02"},
    usage_metadata={"input_tokens": 20, "output_tokens": 7, "total_tokens": 27},
)
out = {
    "langchain_core": langchain_core.__version__,
    "human": env(HumanMessage(content="<turn_context>\ntime: 2026-12-18 09:30 UTC\nchannel: web\n</turn_context>\n\nhello", id="m-human")),
    "ai": env(AIMessage(
        content="Hi there", id="m-ai",
        response_metadata={"model_name": "gpt-oss:120b", "model_provider": "ollama", "provider_message_id": "msg_01", "done": True},
        usage_metadata={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15, "input_token_details": {"cache_read": 3}},
    )),
    "tool_call": env(tool_ai),
    "tool_call_content": json.loads(json.dumps(tool_ai.tool_calls, default=str, ensure_ascii=False)),
    "tool": env(ToolMessage(content="file contents", tool_call_id="toolu_1", name="read_file", id="m-tool", status="success")),
    "tool_error": env(ToolMessage(content="Error: no such file", tool_call_id="toolu_2", name="read_file", id="m-tool-err", status="error")),
    "tool_artifact": env(ToolMessage(
        content=[{"type": "text", "text": "[Generated image: a.png (image/png)]"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}],
        artifact=[{"base64_data": "iVBORw0KGgo=", "mime_type": "image/png", "file_name": "a.png", "kind": "image"}],
        tool_call_id="toolu_3", name="generate_image", id="m-tool-art",
    )),
    "system_event": env(SystemMessage(content="Scheduled task: water the plants", additional_kwargs={"agento_system_event": True}, id="m-sys")),
    "context_overflow": env(SystemMessage(content="The conversation was too long for the model.", additional_kwargs={"agento_system_event": True, "agento_event_kind": "context_overflow"}, id="m-overflow")),
    "summary": env(SystemMessage(content="[Session summary] The user asked about a.txt.", additional_kwargs={"agento_system_event": True, "agento_event_kind": "summary"}, id="m-summary")),
    "state_snapshot": env(SystemMessage(content="Open tasks: none.", additional_kwargs={"agento_system_event": True, "agento_event_kind": "state_snapshot"}, id="m-snap")),
    "legacy_summary": env(AIMessage(content="[Session summary] Earlier we talked.", id="m-legacy-summary")),
}
print(json.dumps(out, indent=1, ensure_ascii=False))
