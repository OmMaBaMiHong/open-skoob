# Graphiti adaptation

Copyright 2024, Zep Software, Inc. Apache-2.0. See Graphiti-LICENSE.txt.

Source: https://github.com/getzep/graphiti/tree/16cdf7045378c8d53ae01f94e2fa60d238cb0f68
Files: graphiti_core/utils/maintenance/edge_operations.py (exact edge deduplication fast path), dedup_helpers.py (exact string normalization).

Adapted in ../relation-facts.ts. Changes: TypeScript implementation; preserve raw wording, chapter evidence, event identity, assertion, and separate validity intervals. No model, network, or graph backend code is imported.
