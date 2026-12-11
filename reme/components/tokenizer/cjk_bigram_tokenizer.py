"""Dependency-free BM25 terms for Chinese, ASCII words and numbers."""

import re

from .base_tokenizer import BaseTokenizer
from ...core.registry import R

# Unified ideographs (including extension and compatibility blocks).
_HAN = "\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002ee5f\U0002f800-\U0002fa1f\U00030000-\U0003347f"
_RUN = re.compile(rf"(?P<han>[{_HAN}]+)|[A-Za-z]+(?:_[A-Za-z]+)*|\d+")
# A fixed character set for pairs, independent of the configurable unigram stoplist.
_FUNCTION_CHARS = frozenset("的了是在有和就都而及与着或一不也没很太真更最把被让给向往从到跟比按拿用来我你他她它们咱这那哪谁啥什怎吗呢吧啊呀哦嗯啦嘛哈呗唉哇噢")


@R.register("cjk_bigram")
class CjkBigramTokenizer(BaseTokenizer):
    """Keep overlapping Han pairs within a run, with filtered unigram fallback."""

    def tokenize(self, texts: list[str], lower: bool = True, **kwargs) -> list[list[str]]:
        # Only the ASCII branch has case. Lower it once per match.
        return [self._tokenize_one(text, lower=lower, **kwargs) for text in texts]

    def _tokenize_one(self, text: str, lower: bool = False, **kwargs) -> list[str]:
        tokens = []
        for match in _RUN.finditer(text):
            run = match[0]
            if match.lastgroup != "han":
                tokens.append(run.lower() if lower else run)
                continue
            if self.filter_stopwords:
                stopwords = self.stopwords
                tokens.extend(c for c in run if c not in stopwords)
            else:
                tokens.extend(run)
            tokens.extend(a + b for a, b in zip(run, run[1:]) if a not in _FUNCTION_CHARS or b not in _FUNCTION_CHARS)
        return tokens

    def _postprocess(self, tokens: list[str], lower: bool) -> list[str]:
        # BaseTokenizer filters *all* terms, including intact mixed pairs and ASCII.
        return [token.lower() for token in tokens] if lower else tokens
