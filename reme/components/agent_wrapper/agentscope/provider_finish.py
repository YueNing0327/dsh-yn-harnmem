"""Observe the wire finish reason that AgentScope normalizes to 'completed'."""

from copy import copy

from agentscope.model import DeepSeekChatModel, OpenAIChatModel

from ...as_llm.hosted_search import ObservedStream


def observe_provider_finish(model):
    """Share the client, but keep the last completion private to this agent turn."""
    if not isinstance(model, (OpenAIChatModel, DeepSeekChatModel)):
        return model
    observed = copy(model)
    observed.provider_finish_reason = None
    parse_completion = observed._parse_completion_response
    parse_stream = observed._parse_stream_response

    def completion(start, response, *args):
        observed.provider_finish_reason = response.choices[0].finish_reason if response.choices else None
        return parse_completion(start, response, *args)

    def stream(start, response):
        observed.provider_finish_reason = None

        def record(chunk):
            if chunk.choices and chunk.choices[0].finish_reason is not None:
                observed.provider_finish_reason = chunk.choices[0].finish_reason

        return parse_stream(start, ObservedStream(response, record))

    observed._parse_completion_response = completion
    observed._parse_stream_response = stream
    return observed
