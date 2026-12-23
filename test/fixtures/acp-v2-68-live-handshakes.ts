// Sanitized live-captured initialize + session/new snapshots for the four
// ACP-V2-68 harnesses. Home paths, binary realpaths, account IDs, session IDs,
// and credentials were replaced or stripped before embedding.
export const ACP_V2_68_LIVE_HANDSHAKES = {
  "devin": {
    "detectedVersion": "3000.17.27",
    "binary": "/opt/bin/devin",
    "outcome": "observed",
    "sentMethods": ["initialize", "session/new", "session/close"],
    "promptFramesSent": 0,
    "initialize": {
      "protocolVersion": 1,
      "agentCapabilities": {
        "loadSession": true,
        "promptCapabilities": {
          "image": true,
          "audio": false,
          "embeddedContext": true,
          "_meta": {"cognition.ai/untrustedPageContent": true, "cognition.ai/cloudSetupOrgId": true}
        },
        "mcpCapabilities": {"http": true, "sse": true},
        "sessionCapabilities": {
          "list": {},
          "delete": {},
          "additionalDirectories": {},
          "close": {
            "_meta": {"cognition.ai/force": true}
          }
        },
        "auth": {},
        "_meta": {
          "cognition.ai/sessionDefaultConfigOptions": true,
          "cognition.ai/multiRootWorkspace": true,
          "cognition.ai/sessionListContentSearch": true,
          "cognition.ai/sessionListOrderBy": ["updated_at", "created_at"],
          "cognition.ai/sessionListSortDirection": true,
          "cognition.ai/sessionRename": true,
          "cognition.ai/persistOnCreate": true,
          "cognition.ai/sessionShare": true,
          "cognition.ai/documentLifecycle": true,
          "cognition.ai/pickup": true,
          "cognition.ai/pickupWithoutPullRequest": true,
          "cognition.ai/terminalLifecycle": true,
          "cognition.ai/editableCommands": true,
          "cognition.ai/commandRevision": true,
          "cognition.ai/chains": true,
          "cognition.ai/megaplan": true,
          "cognition.ai/ruleMentions": true,
          "cognition.ai/mentionTypes": [
            {"type": "file"},
            {"type": "directory"},
            {"type": "git"},
            {"type": "rule", "icon": "book", "label": "Rules"},
            {"type": "skill", "icon": "zap", "label": "Skills"},
            {"type": "plan", "icon": "file-text", "label": "Plans"},
            {"type": "conversation"},
            {"type": "terminal"},
            {"type": "codemap", "icon": "map", "label": "Codemaps"}
          ],
          "cognition.ai/midTurnPrompts": true
        }
      },
      "authMethods": [
        {"id": "devin-browser", "name": "Log in with browser", "description": "Sign in via your browser"}
      ],
      "agentInfo": {"name": "affogato", "title": "Devin Agent", "version": "3000.17.27"},
      "_meta": {"mcpConfigPath": "/workspace/sample"}
    },
    "sessionNew": {
      "sessionId": "sess_devin_01",
      "modes": {
        "currentModeId": "accept-edits",
        "availableModes": [
          {"id": "accept-edits", "name": "Code"},
          {"id": "smart", "name": "Smart"},
          {"id": "ask", "name": "Ask"},
          {"id": "plan", "name": "Plan"},
          {"id": "bypass", "name": "Bypass Permissions"}
        ]
      },
      "configOptions": [
        {
          "id": "mode",
          "name": "Session Mode",
          "category": "mode",
          "type": "select",
          "currentValue": "accept-edits",
          "options": [
            {
              "value": "accept-edits",
              "name": "Code",
              "description": "Write and edit code",
              "_meta": {"cognition.ai/icon": "code"}
            },
            {
              "value": "smart",
              "name": "Smart",
              "description": "Auto-approve actions the model judges safe",
              "_meta": {"cognition.ai/icon": "sparkles"}
            },
            {
              "value": "ask",
              "name": "Ask",
              "description": "Answer questions without code changes",
              "_meta": {"cognition.ai/icon": "message-circle"}
            },
            {
              "value": "plan",
              "name": "Plan",
              "description": "Plan changes before implementing",
              "_meta": {"cognition.ai/icon": "file-text"}
            },
            {
              "value": "bypass",
              "name": "Bypass Permissions",
              "description": "Auto-approve all tool calls unless your organization's policy requires approval",
              "_meta": {"cognition.ai/icon": "shield-off"}
            }
          ]
        },
        {
          "id": "model",
          "name": "Model",
          "description": "AI model to use",
          "category": "model",
          "type": "select",
          "currentValue": "swe-2-flash-medium",
          "options": [
            {
              "value": "swe-2-flash-medium",
              "name": "SWE-2 Flash Medium",
              "_meta": {"cognition.ai/supportsImages": false}
            },
            {
              "value": "swe-1-6-slow",
              "name": "SWE-1.6 Slow",
              "_meta": {"cognition.ai/supportsImages": true}
            }
          ]
        }
      ],
      "_meta": {
        "cognition.ai/planFilePath": "/workspace/sample",
        "cognition.ai/isLocked": false,
        "cognition.ai/lockHolderPid": null
      }
    }
  },
  "cursor": {
    "detectedVersion": "2.0.25",
    "binary": "/opt/bin/cursor",
    "outcome": "observed",
    "sentMethods": ["initialize", "session/new", "session/close"],
    "promptFramesSent": 0,
    "initialize": {
      "protocolVersion": 1,
      "agentCapabilities": {
        "loadSession": true,
        "promptCapabilities": {"image": true, "audio": false, "embeddedContext": true},
        "mcpCapabilities": {"http": true, "sse": true},
        "sessionCapabilities": {
          "list": {},
          "resume": {},
          "close": {}
        },
        "auth": {},
        "_meta": {
          "x.ai/fs_notify": true,
          "x.ai/capabilities": {
            "toolOverrides": {
              "x_keyword_search": false,
              "x_semantic_search": false,
              "x_user_search": false,
              "x_thread_fetch": false
            }
          },
          "x.ai/session/turns/list": true,
          "x.ai/hooks": {
            "blockingEvents": ["pre_tool_use", "stop", "subagent_stop"],
            "decisions": ["deny", "block"],
            "stopSignals": ["continue", "stopReason", "additionalContext"]
          }
        }
      },
      "authMethods": [
        {"id": "cached_token", "name": "cached_token", "description": "Cached token from ~/.grok/auth.json"},
        {"id": "grok.com", "name": "Grok Build", "description": "Sign in with Grok Build"}
      ],
      "_meta": {
        "currentWorkingDirectory": "/workspace/sample",
        "agentVersion": "2.0.25",
        "agentId": "trace_synthetic_01",
        "agentInstanceId": "trace_synthetic_01",
        "hostname": "synthetic-host",
        "metadata": null,
        "cancelRewind": true,
        "availableCommands": [
          {
            "name": "compact",
            "description": "Compress conversation history to save context window",
            "input": null
          },
          {
            "name": "always-approve",
            "description": "Toggle always-approve mode (skip all permission prompts)",
            "input": {"hint": "on|off"}
          },
          {"name": "memory", "description": "Browse, view, and manage your memories", "input": null},
          {"name": "flush", "description": "Flush conversation memory to disk now", "input": null},
          {
            "name": "dream",
            "description": "Run memory consolidation (merge new notes into organized topics)",
            "input": null
          },
          {"name": "context", "description": "Show context window usage and session stats", "input": null},
          {
            "name": "session-info",
            "description": "Show session details (model, turns, context usage)",
            "input": null
          },
          {
            "name": "feedback",
            "description": "Send feedback about the current session",
            "input": {"hint": "feedback text"}
          }
        ],
        "sessionRecap": true,
        "voiceMode": true,
        "grokShell": false,
        "x.ai/mcp/sdk": false,
        "x.ai/pluginDirs": false,
        "mcpServers": [],
        "mcpApps": false,
        "feedbackTraceOffer": false,
        "commandMoves": true,
        "modelState": {
          "currentModelId": "default",
          "availableModels": [
            {
              "modelId": "default",
              "name": "Auto",
              "_meta": {"agentType": "grok-build-plan"}
            }
          ],
          "_meta": {"acceptsUnlistedModelIds": true}
        }
      }
    },
    "sessionNew": {
      "sessionId": "sess_cursor_01",
      "modes": {
        "currentModeId": "default",
        "availableModes": [
          {"id": "default", "name": "Agent"},
          {"id": "plan", "name": "Plan"},
          {"id": "ask", "name": "Ask"}
        ]
      },
      "models": {
        "currentModelId": "grok-4.7",
        "availableModels": [
          {
            "modelId": "grok-4.7",
            "name": "Grok 4.7",
            "description": "SpaceXAI's most powerful model, built for complex coding and knowledge work.",
            "_meta": {"agentType": "grok-build-plan", "totalContextTokens": 256000}
          }
        ],
        "_meta": {"acceptsUnlistedModelIds": true}
      },
      "configOptions": [
        {
          "id": "model",
          "name": "Model",
          "category": "model",
          "type": "select",
          "currentValue": "grok-4.7",
          "options": [
            {"value": "grok-4.7", "name": "Grok 4.7"}
          ]
        }
      ],
      "_meta": {
        "currentWorkingDirectory": "/workspace/sample",
        "isGitRepo": false,
        "gitRoot": null,
        "showNonGitWarning": false,
        "feedbackEnabled": true,
        "x.ai/cursorProjectPolicy": true,
        "x.ai/sessionConfig": {
          "options": [
            {"id": "grok-4.7", "category": "model", "label": "Grok 4.7", "selected": true}
          ]
        },
        "x.ai/sessionDetail": {
          "sessionId": "sess_cursor_01",
          "kind": "build",
          "cwd": "/workspace/sample",
          "currentModelId": "grok-4.7"
        },
        "codebaseIndexed": [],
        "x.ai/memoryNotesWritable": false
      }
    }
  },
  "claude-acp": {
    "detectedVersion": "0.118.1",
    "binary": "/opt/bin/claude-acp",
    "outcome": "observed",
    "sentMethods": ["initialize", "session/new", "session/close"],
    "promptFramesSent": 0,
    "initialize": {
      "protocolVersion": 1,
      "agentCapabilities": {
        "_meta": {
          "claudeCode": {"promptQueueing": true}
        },
        "promptCapabilities": {"image": true, "embeddedContext": true},
        "mcpCapabilities": {"http": true, "sse": true, "acp": true},
        "auth": {
          "logout": {},
          "status": {}
        },
        "quota": {},
        "providers": {},
        "loadSession": true,
        "sessionCapabilities": {
          "additionalDirectories": {},
          "close": {},
          "delete": {},
          "fork": {},
          "list": {},
          "options": {},
          "resume": {},
          "status": {},
          "systemPrompt": {
            "mode": {
              "override": {}
            }
          },
          "title": {}
        }
      },
      "agentInfo": {"name": "@agentclientprotocol/claude-agent-acp", "title": "Claude Agent", "version": "0.118.1"},
      "authMethods": [],
      "_meta": {
        "sessionRead": {"supported": true},
        "steering": {"supported": true}
      }
    },
    "sessionNew": {
      "sessionId": "sess_claude-acp_01",
      "modes": {
        "currentModeId": "auto",
        "availableModes": [
          {"id": "default", "name": "Manual", "description": "Always ask before making changes"},
          {"id": "acceptEdits", "name": "Accept edits", "description": "Automatically accept all file edits"},
          {"id": "plan", "name": "Plan", "description": "Create a plan before making changes"},
          {"id": "auto", "name": "Auto", "description": "Claude handles permission decisions"},
          {"id": "bypassPermissions", "name": "Bypass permissions", "description": "Accepts all permissions"}
        ]
      },
      "configOptions": [
        {
          "id": "model",
          "name": "Model",
          "description": "AI model to use",
          "category": "model",
          "type": "select",
          "currentValue": "default",
          "options": [
            {"value": "default", "name": "Default (recommended)", "description": "Opus"},
            {
              "value": "opus",
              "name": "Opus 5.5",
              "description": "Opus 5.5 · For complex work and everyday tasks · $4/$20 per Mtok"
            },
            {
              "value": "fable",
              "name": "Fable 5.2",
              "description": "Fable 5.2 · For your toughest challenges · $8/$40 per Mtok"
            },
            {
              "value": "sonnet",
              "name": "Sonnet 5.5",
              "description": "Sonnet 5.5 · Most efficient for simpler tasks · $2/$10 per Mtok"
            },
            {
              "value": "haiku",
              "name": "Haiku 5.5",
              "description": "Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)"
            }
          ]
        },
        {
          "id": "effort",
          "name": "Effort",
          "description": "Available effort levels for this model",
          "category": "thought_level",
          "type": "select",
          "currentValue": "default",
          "options": [
            {"value": "default", "name": "Default"},
            {"value": "low", "name": "Low"},
            {"value": "medium", "name": "Medium"},
            {"value": "high", "name": "High"},
            {"value": "xhigh", "name": "Xhigh"},
            {"value": "max", "name": "Max"}
          ]
        },
        {
          "id": "fast",
          "name": "Fast mode",
          "description": "Faster responses on supported models",
          "category": "speed",
          "type": "boolean",
          "currentValue": false
        },
        {
          "id": "ultracode",
          "name": "Ultracode",
          "description": "Dynamic workflows on every task, at any effort level",
          "category": "model_config",
          "type": "boolean",
          "currentValue": false
        },
        {
          "id": "mode",
          "name": "Mode",
          "description": "Session permission mode",
          "category": "mode",
          "type": "select",
          "currentValue": "auto",
          "options": [
            {"value": "default", "name": "Manual", "description": "Always ask before making changes"},
            {
              "value": "acceptEdits",
              "name": "Accept edits",
              "description": "Automatically accept all file edits"
            },
            {"value": "plan", "name": "Plan", "description": "Create a plan before making changes"},
            {"value": "auto", "name": "Auto", "description": "Claude handles permission decisions"},
            {
              "value": "bypassPermissions",
              "name": "Bypass permissions",
              "description": "Accepts all permissions"
            }
          ]
        },
        {
          "id": "agent",
          "name": "Agent",
          "description": "Main-thread agent persona",
          "type": "select",
          "currentValue": "default",
          "options": [
            {"value": "default", "name": "Default", "description": "Standard Claude Code agent"},
            {
              "value": "executor",
              "name": "executor",
              "description": "TDD implementation, 2-pass max remediation, and project-context-alignment specialist (inherits parent model by default). Implements approved tickets and plans with observable behavioral tests, applies 2-pass max review remediations, and performs bounded doc/state sweeps."
            },
            {
              "value": "orchestrator",
              "name": "orchestrator",
              "description": "Primary frontier strategist and orchestrator. Runs ultra-mode, conditionally loads ultra-principles, routes greenfield and brownfield work across planner, executor, researcher, and reviewer, and manages verification skills and project housekeeping."
            },
            {
              "value": "planner",
              "name": "planner",
              "description": "Lead architect, research synthesizer, and specification/TDD planner (inherits parent model by default). Synthesizes research, validates deeply against the live codebase, authors ADRs, design blueprints, GLOSSARY updates, SPEC/PLAN documents, and TDD/ticket strategies."
            },
            {
              "value": "researcher",
              "name": "researcher",
              "description": "Internal codebase explorer and external primary-source technical researcher (inherits parent model by default). Maps architecture, traces causal bugs, queries MCP servers, web docs, and lockfiles, and synthesizes provenance-cited findings."
            },
            {
              "value": "reviewer",
              "name": "reviewer",
              "description": "Multi-axis independent verifier, reviewer, and preflight gate specialist (inherits parent model by default). Supports single-agent or parallel multi-agent reviews across Specs, Coding Standards, Architecture, Integration, Security, and UAT preflight."
            }
          ]
        }
      ]
    },
    "receivedNotifications": {"_auth/status_update": 1, "auth/status_update": 1, "session/update": 1},
    "authStatusUpdates": [
      {"method": "_auth/status_update", "status": "other"},
      {"method": "auth/status_update", "status": "other"}
    ]
  },
  "github-copilot": {
    "detectedVersion": "1.0.129",
    "binary": "/opt/bin/github-copilot",
    "outcome": "observed",
    "sentMethods": ["initialize", "session/new", "session/close"],
    "promptFramesSent": 0,
    "initialize": {
      "protocolVersion": 1,
      "agentCapabilities": {
        "auth": {
          "logout": {}
        },
        "loadSession": true,
        "mcpCapabilities": {"http": true, "sse": true},
        "promptCapabilities": {"image": true, "audio": false, "embeddedContext": true},
        "sessionCapabilities": {
          "close": {},
          "list": {}
        }
      },
      "agentInfo": {"name": "Copilot", "title": "Copilot", "version": "1.0.129"},
      "authMethods": [
        {
          "id": "copilot-login",
          "name": "Log in with Copilot CLI",
          "description": "Run `copilot login` in the terminal"
        }
      ],
      "_meta": {
        "steering": {"supported": true},
        "github.com/copilot": {"approveReadOnlyShellCommands": false}
      }
    },
    "sessionNew": {
      "configOptions": [
        {
          "type": "select",
          "id": "mode",
          "name": "Mode",
          "category": "mode",
          "description": "Controls how Copilot responds: a conversational agent, planning multi-step work, or autonomous autopilot.",
          "currentValue": "https://agentclientprotocol.com/protocol/session-modes#agent",
          "options": [
            {
              "value": "https://agentclientprotocol.com/protocol/session-modes#agent",
              "name": "Agent",
              "description": "Default agent mode for conversational interactions"
            },
            {
              "value": "https://agentclientprotocol.com/protocol/session-modes#plan",
              "name": "Plan",
              "description": "Plan mode for creating and executing multi-step plans"
            },
            {
              "value": "https://agentclientprotocol.com/protocol/session-modes#autopilot",
              "name": "Autopilot",
              "description": "Autonomous mode that enables allow-all and runs until task completion without user interaction (experimental)"
            }
          ]
        },
        {
          "type": "select",
          "id": "allow_all",
          "name": "Permissions",
          "category": "permissions",
          "description": "Controls whether Copilot prompts for approval before using tools, accessing paths, or fetching URLs.",
          "currentValue": "off",
          "options": [
            {
              "value": "off",
              "name": "Manual",
              "description": "Require approval for tool, path, and URL requests"
            },
            {
              "value": "auto",
              "name": "Assisted",
              "description": "LLM review approves requests it judges safe; prompts otherwise. Not a security boundary."
            },
            {
              "value": "on",
              "name": "Allow All",
              "description": "Automatically approve all tool, path, and URL requests"
            }
          ]
        }
      ],
      "modes": {
        "availableModes": [
          {
            "id": "https://agentclientprotocol.com/protocol/session-modes#agent",
            "name": "Agent",
            "description": "Default agent mode for conversational interactions"
          },
          {
            "id": "https://agentclientprotocol.com/protocol/session-modes#plan",
            "name": "Plan",
            "description": "Plan mode for creating and executing multi-step plans"
          },
          {
            "id": "https://agentclientprotocol.com/protocol/session-modes#autopilot",
            "name": "Autopilot",
            "description": "Autonomous mode that enables allow-all and runs until task completion without user interaction (experimental)"
          }
        ],
        "currentModeId": "https://agentclientprotocol.com/protocol/session-modes#agent"
      },
      "sessionId": "sess_github-copilot_01"
    }
  }
}
