# Arquitectura del Sistema ECC (Agent Engineering OS)

**Versión:** 2.2.3  
**Última actualización:** Noviembre 2026

---

## 📋 Tabla de Contenidos

1. [Visión General](#visión-general)
2. [Capas Arquitectónicas](#capas-arquitectónicas)
3. [Componentes Principales](#componentes-principales)
4. [Flujo de Ejecución](#flujo-de-ejecución)
5. [Orquestación de Agentes](#orquestación-de-agentes)
6. [Sistema de Hooks](#sistema-de-hooks)
7. [Gestión de Contexto](#gestión-de-contexto)
8. [Integración Multi-Plataforma](#integración-multi-plataforma)
9. [Seguridad y Gobernanza](#seguridad-y-gobernanza)
10. [Principios de Diseño](#principios-de-diseño)

---

## Visión General

ECC es un **sistema operativo para agentes de ingeniería** que transforma cómo los LLM trabajan con código. Proporciona:

```
Plan → Test → Implement → Review → Verify → Remember → Improve
```

**Componentes entregables:**
- 71 agentes especializados
- 311 habilidades (skills) reutilizables
- 97 comandos legados (shims de compatibilidad)
- Hooks basados en eventos
- Reglas siempre cargadas (por lenguaje/proyecto)
- Scripts de utilidad Node.js
- 14 configuraciones de servidor MCP
- Integración multi-plataforma (Claude Code, Codex, OpenCode, Cursor, etc.)

---

## Capas Arquitectónicas

```
┌──────────────────────────────────────────────────────┐
│ Superficie de Operador                               │
│ CLI | Plugin | TUI | HUD/Statusline | Puertas de QA │
├──────────────────────────────────────────────────────┤
│ Capa Adaptadora de Plataforma                        │
│ Claude Code | Codex | OpenCode | Cursor | Zed, etc. │
├──────────────────────────────────────────────────────┤
│ Runtime de Worktree, Sesión y Cola                   │
│ Orquestación | Sesiones | Colas | Notificaciones    │
├──────────────────────────────────────────────────────┤
│ Bucle de Observabilidad y Evaluación                 │
│ Trazas | Snapshots | Riesgo | Auditoría | Playbooks │
├──────────────────────────────────────────────────────┤
│ Núcleo de Habilidades y Agentes                      │
│ Agentes | Skills | Hooks | Rules | MCP Servers      │
├──────────────────────────────────────────────────────┤
│ Seguridad y Plataforma Comercial                     │
│ AgentShield | Escaneo | Gobernanza | Auditoría       │
└──────────────────────────────────────────────────────┘
```

### 1. Superficie de Operador
Interfaces de usuario para interactuar con el sistema:
- **CLI**: Comandos de línea de comandos vía `npx ecc-universal`
- **Plugin Native**: Integración con marketplaces de agentes
- **TUI**: Terminal User Interface para control interactivo
- **HUD/Statusline**: Visualización siempre visible de estado
- **Puertas de QA**: Validación en CI/CD

### 2. Capa Adaptadora
Abstracción que permite ejecutar en múltiples plataformas:
- Detecta el harness disponible (Claude Code, Codex, etc.)
- Adapta la configuración específica de la plataforma
- Normaliza eventos y permisos
- Mapea API de herramientas nativas

### 3. Runtime de Orquestación
Gestiona la ejecución en tiempo de ejecución:
- **Worktrees**: Árboles de trabajo independientes
- **Sesiones**: Contexto de ejecución con historial
- **Colas**: Gestión de tareas pendientes y conflictos
- **Notificaciones**: Eventos de cambio de estado

### 4. Observabilidad y Evaluación
Seguimiento y mejora continua:
- Trazas JSONL de cada ejecución
- Snapshots de estado
- Ledger de riesgo y seguridad
- Auditoría del harness
- Playbooks promovidos

### 5. Núcleo de Habilidades y Agentes
Los componentes reutilizables principales (ver sección siguiente)

### 6. Seguridad y Gobernanza
Validación y cumplimiento:
- AgentShield: escaneo de seguridad
- Políticas SARIF
- Auditoría de configuración
- Gestión de secretos

---

## Componentes Principales

### 📁 Estructura de Directorios

```
agents/              → 71 agentes especializados (Markdown)
skills/              → 311 habilidades reutilizables (Markdown + arquivos)
commands/            → 97 comandos legados (shims de compatibilidad)
hooks/               → Automatizaciones basadas en eventos
rules/               → Directrices siempre cargadas (por lenguaje)
scripts/             → Utilidades Node.js para CLI y administración
mcp-configs/         → Configuraciones de servidores MCP
schemas/             → Validación JSON Schema
manifests/           → Definiciones de instalación y perfiles
.kiro/               → Configuración específica de Kiro
.claude/             → Configuración específica de Claude Code
.codex/              → Configuración específica de Codex
(similar para otros harnesses)
```

---

## Componentes Clave Explicados

### 1. **Agentes (71 total)**

Los agentes son entidades especializadas para tareas específicas de ingeniería.

**Formato:** `agents/<nombre>.md` (Markdown con instrucciones)

**Categorías principales:**

| Categoría | Ejemplos | Propósito |
|-----------|----------|----------|
| **Planning** | planner, architect | Diseño e planificación |
| **QA** | code-reviewer, security-reviewer, tdd-guide | Revisión y pruebas |
| **Build** | build-error-resolver, cpp-build-resolver, go-build-resolver | Resolución de errores |
| **Language-Specific** | python-reviewer, rust-reviewer, typescript-reviewer | Revisión por lenguaje |
| **Framework** | react-reviewer, django-reviewer, springboot-patterns | Revisión por framework |
| **Domain** | healthcare-reviewer, network-architect, mle-reviewer | Revisión de dominio |
| **Specialized** | loop-operator, harness-optimizer, agent-evaluator | Operaciones especiales |

**Uso proactivo:**
- Características complejas → `planner`
- Código escrito/modificado → `code-reviewer`
- Nuevo feature/bug fix → `tdd-guide`
- Decisiones arquitectónicas → `architect`
- Código sensible a seguridad → `security-reviewer`

### 2. **Habilidades (311 total)**

Las habilidades son bloques de construcción reutilizables para flujos de trabajo.

**Formato:**
```
skills/<nombre>/
  ├── SKILL.md                    # Definición de habilidad
  ├── agents/                     # Configuraciones por plataforma
  │   └── openai.yaml
  ├── references/                 # Archivos de referencia (opcional)
  │   └── <archivos-de-apoyo>
  └── <archivos-adicionales>
```

**Tipos principales:**

| Tipo | Ejemplos | Propósito |
|------|----------|----------|
| **Testing** | tdd-workflow, e2e-testing, react-testing | Pruebas |
| **Development** | frontend-patterns, backend-patterns, api-design | Desarrollo |
| **Security** | security-review, security-scan | Seguridad |
| **Ops** | deployment-patterns, docker-patterns | Operaciones |
| **Research** | deep-research, search-first | Investigación |
| **ML** | pytorch-patterns, mle-workflow | Machine Learning |
| **Domain** | django-patterns, kubernetes-patterns | Específicas de dominio |

**Características importantes:**
- Totalmente independientes (cada skill es autónomo)
- Pueden incluir codemaps para navegación de código
- Soportan referencias a archivos externo via `#[[file:...]]`
- Pueden ser llamados vía `/comando` o `@habilidad`

### 3. **Comandos (97 total - Legados)**

Entrada por slash legacy para compatibilidad durante migración.

**Estructura:**
```
commands/
├── plan.md              # /plan
├── code-review.md       # /code-review
├── build-fix.md         # /build-fix
├── tdd.md               # /tdd (shim que apunta a skill)
└── ...
```

**Nota:** La dirección estratégica es **skills-first**. Los comandos seguirán existiendo pero son punto de entrada para habilidades.

### 4. **Hooks (Automatización Basada en Eventos)**

Los hooks permiten ejecución automática cuando ocurren eventos específicos.

**Tipos de eventos:**
```json
{
  "fileEdited": "Se guardó un archivo",
  "fileCreated": "Se creó un nuevo archivo",
  "fileDeleted": "Se eliminó un archivo",
  "promptSubmit": "Se envió un mensaje",
  "agentStop": "Un agente terminó su ejecución",
  "preToolUse": "Antes de que se ejecute una herramienta",
  "postToolUse": "Después de que se ejecute una herramienta",
  "preTaskExecution": "Antes de iniciar tarea spec",
  "postTaskExecution": "Después de completar tarea spec",
  "userTriggered": "Disparado manualmente por usuario"
}
```

**Acciones disponibles:**
- `askAgent`: Envía mensaje a agente
- `runCommand`: Ejecuta comando de shell

**Ejemplo:**
```json
{
  "name": "Lint on Save",
  "version": "1.0.0",
  "when": {
    "type": "fileEdited",
    "patterns": ["*.ts", "*.tsx"]
  },
  "then": {
    "type": "runCommand",
    "command": "npm run lint"
  }
}
```

**Ubicación:**
- Global: `~/.claude/hooks/hooks.json`
- Por proyecto: `.kiro/hooks/`
- Por harness: `.codex/hooks/`, `.cursor/hooks/`, etc.

### 5. **Reglas (Directrices Siempre Cargadas)**

Contexto que se carga automáticamente para aplicar estándares.

**Estructura:**
```
rules/
├── common/
│   ├── coding-standards.md
│   ├── error-handling.md
│   ├── security.md
│   └── testing.md
├── typescript/
│   ├── conventions.md
│   ├── async-patterns.md
│   └── type-safety.md
├── python/
├── rust/
├── java/
└── (otros lenguajes)
```

**Propósito:** 
- Aplicar estándares automáticamente
- Reducir decisiones arquitectónicas
- Mejorar consistencia del equipo

### 6. **Configuración MCP (Model Context Protocol)**

Integración con herramientas externas vía protocolo estándar.

**Ubicación:** `mcp-configs/mcp-servers.json`

**Tipos soportados:**
- AWS documentation
- Database tools
- File system operations
- Web search
- Custom MCP servers

```json
{
  "mcpServers": {
    "aws-docs": {
      "command": "uvx",
      "args": ["awslabs.aws-documentation-mcp-server@latest"],
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

---

## Flujo de Ejecución

### Flujo Principal de ECC

```
1. Usuario entra en sesión de Claude Code
   ↓
2. Detecta instalación de ECC
   ↓
3. Carga componentes según perfil/plataforma
   ├─ Reglas (por lenguaje)
   ├─ Agentes disponibles
   ├─ Habilidades registradas
   ├─ Hooks del usuario
   └─ Configuración MCP
   ↓
4. Usuario envía solicitud
   ↓
5. Sistema intenta hacer match con:
   ├─ Si es comando slash → ejecuta skill
   ├─ Si hay hook pre-trigger → ejecuta hook
   ├─ Continúa con lógica normal del agente
   └─ Si aplica hook post-trigger → ejecuta hook
   ↓
6. Si se requiere especialista → invoca subagente
   ↓
7. Resultado se retorna al usuario
   ↓
8. Sistema registra en histórico/memoria
```

### Ciclo de Desarrollo TDD

Patrón enforced por `tdd-guide`:

```
1. RED (Escribir test que falla)
   └─ Test debe FALLAR
   
2. GREEN (Implementar lo mínimo)
   └─ Test debe PASAR
   
3. IMPROVE (Refactorizar)
   ├─ Mantener tests pasando
   ├─ Verificar coverage 80%+
   └─ Limpiar código
```

### Bucle de Revisión de Código

Después de escribir código:
```
1. Código escrito
   ↓
2. code-reviewer invocado (proactivo)
   ├─ Chequea CRITICAL/HIGH
   ├─ Señala issues de seguridad
   ├─ Verifica patrones del proyecto
   └─ Genera feedback
   ↓
3. Se corrigen issues críticos
   ↓
4. Se resuelven issues de seguridad
   ↓
5. Code aprobado → listos para commit
```

---

## Orquestación de Agentes

### Estrategia de Delegación Proactiva

Los agentes se invocan automáticamente sin esperar instrucción explícita:

| Situación | Agente | Por qué |
|-----------|--------|--------|
| Feature compleja | `planner` | Descomposición y planificación |
| Código nuevo/modificado | `code-reviewer` | QA inmediata |
| Bug fix o feature | `tdd-guide` | Garantizar coverage 80%+ |
| Decisión arquitectónica | `architect` | Diseño escalable |
| Código sensible a seguridad | `security-reviewer` | Cumplimiento y vulnerabilidades |
| Cambios en ML/pipelines | `mle-reviewer` | Reproducibilidad y evaluación |
| Fallo en build | `build-error-resolver` | Diagnóstico rápido |

### Ejecución en Paralelo

Para operaciones independientes:
```
Tarea A (security-review)  ─┐
Tarea B (performance-audit)─┼─→ Resultados combinados
Tarea C (docs-update)      ─┘
```

### Control de Loops Autónomos

El agente `loop-operator` gestiona ejecuciones continuas:
- Monitorea stalls
- Interviene cuando se detectan fallos
- Mantiene logs de progreso
- Implementa backoff exponencial

---

## Sistema de Hooks

### Arquitectura de Hooks

```
Evento gatillador
    ↓
¿Coincide el patrón? 
    ├─ No → Continuar normalmente
    └─ Sí → Ejecutar hook
         ├─ askAgent: Consulta al agente
         └─ runCommand: Ejecuta comando
         ↓
    Resultado del hook
         ├─ Si niega acceso → BLOQUEAR operación
         └─ Si aprueba → CONTINUAR operación
```

### Tipos de Hooks Comunes

**1. PreToolUse para Validación**
```json
{
  "when": {
    "type": "preToolUse",
    "toolTypes": ["write", "shell"]
  },
  "then": {
    "type": "askAgent",
    "prompt": "¿Es seguro ejecutar esto?"
  }
}
```

**2. FileEdited para Linting**
```json
{
  "when": {
    "type": "fileEdited",
    "patterns": ["**/*.ts"]
  },
  "then": {
    "type": "runCommand",
    "command": "npm run lint"
  }
}
```

**3. PostTaskExecution para Validación**
```json
{
  "when": {
    "type": "postTaskExecution"
  },
  "then": {
    "type": "runCommand",
    "command": "npm run test"
  }
}
```

### Detección de Loops Circulares

ECC detecta y previene loops circulares:
- PreToolUse Hook A → Requiere Tool X
- Tool X → Gatilla Hook A
- **Solución:** Se honor hook superior, se saltan hooks anidados idénticos

---

## Gestión de Contexto

### Presupuesto de Tokens

**Estrategia de Ahorro:**
- Usar Claude Haiku 4.5 (90% de capacidad Sonnet, 3x más barato):
  - Agentes ligeros con invocación frecuente
  - Pair programming y generación de código
  - Agentes worker en sistemas multi-agente
  
- Usar Claude Sonnet 5 (Mejor modelo de código):
  - Desarrollo principal
  - Orquestación de workflows
  - Tareas complejas de código
  
- Usar Claude Opus 5 (Razonamiento profundo):
  - Decisiones arquitectónicas complejas
  - Razonamiento máximo
  - Investigación y análisis

### Evitar Últimos 20% del Context Window

Situaciones donde no es recomendable usar el 100%:
- Refactorización de código a gran escala
- Implementación de features que tocan múltiples archivos
- Debugging de interacciones complejas

**Tareas que toleran mayor uso:**
- Ediciones de un solo archivo
- Creación de utilidades independientes
- Actualizaciones de documentación
- Fixes de bugs simples

### Compactación Automática

ECC automatiza la compactación de contexto:
1. Resumen de sesión generado automáticamente
2. Se guarda en memoria/historial
3. Se recarga en siguiente sesión
4. No se pierde información importante

---

## Integración Multi-Plataforma

### Matriz de Compatibilidad de Harnesses

| Plataforma | Plugins | Hooks | Skills | Agentes | MCP | Estado |
|-----------|---------|-------|--------|---------|-----|--------|
| Claude Code | ✅ Nativo | ✅ Nativo | ✅ Nativo | ✅ | ✅ | Completo |
| Codex | ✅ Nativo | ⚠️ Limitado | ✅ | ✅ | ✅ | Funcional |
| OpenCode | ✅ | ⚠️ Limited | ✅ | ✅ | ✅ | Funcional |
| Cursor | ✅ Adaptador | ⚠️ Local | ✅ | ✅ | ⚠️ | Parcial |
| Zed | ✅ Adaptador | ⚠️ Local | ✅ | ✅ | ✅ | Parcial |
| Gemini | ✅ Adaptador | ⚠️ Local | ✅ | ✅ | ⚠️ | Parcial |
| CLI/Terminal | ⚠️ Limitado | ⚠️ Manual | ✅ | ✅ | ✅ | Parcial |

### Instalación Específica por Plataforma

**Claude Code (Recomendado):**
```bash
npx ecc-universal@2.2.3 setup
# o
/plugin marketplace add https://github.com/affaan-m/ECC
/plugin install ecc@ecc
```

**Codex:**
```bash
codex plugin marketplace add affaan-m/ECC
codex plugin add ecc@ecc
```

**Cursor:**
```bash
./install.sh --profile minimal --target cursor
```

**Terminal/CLI únicamente:**
```bash
npm install -g ecc-universal
ecc --help
```

---

## Seguridad y Gobernanza

### Principios de Seguridad

**1. Never Hardcode Secrets**
- API keys, passwords, tokens → Siempre en variables de entorno
- Use secret managers (AWS Secrets, HashiCorp Vault)
- Validar que secretos requeridos existan al iniciar

**2. Validación de Entrada**
- Validar TODOS los inputs en límites del sistema
- Usar validación basada en schema (Zod, etc.)
- Fallar rápido con mensajes claros
- Nunca confiar en datos externos (APIs, archivos, entrada de usuario)

**3. Prevención SQL/XSS**
- Siempre usar queries parametrizadas
- Sanitizar HTML
- Nunca concatenar queries

**4. CSRF Protection**
- Tokens de CSRF en todos los formularios
- Validar origin headers

**5. Rate Limiting**
- Aplicar en TODOS los endpoints
- Escalar por IP/usuario
- Logs de intentos sospechosos

### Proceso de Respuesta de Seguridad

```
1. PROBLEMA DETECTADO
   ↓
2. PARAR INMEDIATAMENTE
   ↓
3. Invocar security-reviewer
   ├─ Categorizar severidad
   ├─ Identificar blast radius
   └─ Generar patch
   ↓
4. FIJAR issues CRÍTICOS
   ↓
5. Rotar secretos expuestos
   ↓
6. Revisar codebase en busca de issues similares
   ↓
7. Verificar en prod (si aplica)
```

### AgentShield

Escáner de seguridad integrado que detecta:
- Inyección de prompts
- Configuración de riesgo
- Secretos en archivos
- Permisos peligrosos
- Configuración MCP insegura

---

## Principios de Diseño

### 1. **Inmutabilidad (CRÍTICO)**

**NUNCA mutar objetos existentes, SIEMPRE crear nuevas copias:**

```javascript
// INCORRECTO
function modify(original, field, value) {
  original[field] = value;  // ❌ Mutación
  return original;
}

// CORRECTO
function update(original, field, value) {
  return { ...original, [field]: value };  // ✅ Nueva copia
}
```

**Por qué:**
- Previene efectos secundarios ocultos
- Facilita debugging
- Habilita concurrencia segura

### 2. **Muchos Archivos Pequeños > Pocos Archivos Grandes**

**Objetivos:**
- Alta cohesión, bajo acoplamiento
- 200-400 líneas típicas, máximo 800
- Organizar por feature/dominio, NO por tipo

**Estructura INCORRECTA:**
```
src/
├── components/      (GroupBy type)
├── utils/
├── services/
└── constants/
```

**Estructura CORRECTA:**
```
src/
├── auth/           (GroupBy domain)
│   ├── components.tsx
│   ├── hooks.ts
│   ├── service.ts
│   └── types.ts
├── payments/
└── dashboard/
```

### 3. **Manejo de Errores Comprehensivo**

```javascript
// En CADA nivel:
try {
  // Operación
} catch (error) {
  // 1. Log contexto detallado (backend)
  logger.error("Payment failed", {
    userId: user.id,
    amount: amount,
    error: error.message
  });
  
  // 2. Mensaje user-friendly (frontend)
  throw new UserFacingError("Payment processing failed");
  
  // 3. NUNCA silenciar errores
}
```

### 4. **Validación en Límites del Sistema**

```javascript
// API endpoint (límite del sistema)
app.post("/api/users", (req, res) => {
  // ✅ Validar aquí
  const { name, email } = validateUserInput(req.body);
  
  // Business logic usa datos validados
  const user = createUser(name, email);
});
```

### 5. **Coverage Mínimo 80%**

Tipos de test requeridos (TODOS):
1. **Unit Tests** - Funciones individuales
2. **Integration Tests** - Endpoints API, operaciones BD
3. **E2E Tests** - Flujos críticos de usuario (Playwright)

---

## Flujo de Desarrollo Recomendado

### Para Nuevas Features

```
1. PLAN (planner agent)
   ├─ Descomponer en fases
   ├─ Identificar dependencias
   └─ Evaluar riesgos
   
2. TDD (tdd-guide agent)
   ├─ RED: Escribir test que falla
   ├─ GREEN: Implementar lo mínimo
   └─ IMPROVE: Refactorizar, 80%+ coverage
   
3. REVIEW (code-reviewer agent)
   ├─ Security checks
   ├─ Pattern compliance
   └─ Quality gate
   
4. COMMIT & PUSH (git workflow)
   ├─ Commit message: conventional commits
   ├─ PR comprehensive summary
   └─ Push con -u flag si es nueva rama
```

### Para Bugs

```
1. REPRODUCE (crear test que falla)
2. DIAGNOSE (code-explorer si es complejo)
3. FIX (implementación mínima)
4. TEST (tdd-guide para coverage)
5. REVIEW (code-reviewer)
6. DEPLOY (deployment patterns)
```

---

## Configuración Recomendada Inicial

### Instalación Mínima (Rápido)
```bash
npx ecc-universal@2.2.3 install --profile minimal --target claude
```

### Instalación Core (Recomendado)
```bash
npx ecc-universal@2.2.3 setup
# Seleccionar: Global user, Standard hooks, Confirm
```

### Instalación Completa (Con todo)
```bash
npx ecc-universal@2.2.3 install --profile full --target claude --enable-hooks
```

### Post-instalación
```bash
# Verificar instalación
npm run doctor

# Ver componentes instalados
node scripts/ecc.js list-installed

# Activar skills específicas
/skill-create nombre-skill
```

---

## Casos de Uso Principales

### 1. Desarrollo Ágil
Escribir features rápido con TDD, revisar código automáticamente.

### 2. Refactorización Segura
Usar `refactor-cleaner` para eliminar código muerto mientras `code-reviewer` supervisa.

### 3. Onboarding Brownfield
`spec-miner` extrae especificaciones de proyectos existentes.

### 4. ML Production
`mle-reviewer` supervisa pipelines con reproducibilidad, evaluación, serving, monitoreo.

### 5. Operaciones Multi-Equipo
`loop-operator` orquesta ejecuciones autónomas con intervención supervisada.

---

## Almacenamiento y Persistencia

### Memoria y Continuidad

**Ubicaciones de almacenamiento:**
- **Global:** `~/.claude/` (configuración del usuario)
- **Por proyecto:** `.kiro/`, `.claude/`, `.codex/`, etc.
- **Local:** Histórico de sesiones, codemaps en caché

**Que se persiste:**
- Configuración de hooks
- Histórico de sesiones
- Lecciones aprendidas
- Codemaps generados
- Secretos (en gestión de secretos, NO en archivos)

---

## Monitoreo y Observabilidad

### Status y Healthchecks

```bash
# Estado general del sistema
npm run status

# Auditoría del harness
npm run harness:audit --format json

# Readiness check de observabilidad
npm run observability:ready

# Inspeccionar sesión actual
node scripts/session-inspect.js
```

### Métricas Clave

1. **Context usage**: % del budget consumido
2. **Tool execution**: Herramientas invocadas, duración
3. **Agent activity**: Agentes activos, tareas delegadas
4. **Queue state**: PRs abiertos, CI status, conflictos
5. **Cost estimate**: Tokens estimados, costo en dinero

---

## Referencia Rápida de Comandos

```bash
# Setup y administración
npx ecc-universal setup                    # Instalación guiada
npx ecc-universal install --profile minimal  # Mínimo
npx ecc-universal uninstall                # Desinstalar

# Información
node scripts/ecc.js list-installed         # Listar componentes
node scripts/ecc.js doctor                 # Diagnóstico
node scripts/ecc.js repair                 # Reparar instalación

# Desarrollo
npm run dev                                # Dev server
npm run test                               # Ejecutar tests
npm run build                              # Compilar

# Testing
npm run lint                               # Linting
npm run format                             # Formattear código
npm run test:coverage                      # Coverage report

# Operaciones
npm run status                             # Estado actual
npm run observability:ready                # Health check
npm run harness:audit                      # Auditar harness
```

---

## Próximos Pasos

1. **Instalar ECC:** `npx ecc-universal@2.2.3 setup`
2. **Explorar skills:** `/skill-stocktake` para ver todas disponibles
3. **Crear primeros hooks:** `/hookify` para crear conversacionalmente
4. **Leer AGENTS.md:** Entender qué agentes están disponibles
5. **Configurar reglas:** Copiar `rules/common` + lenguaje específico

---

## Recursos Adicionales

- **README.md**: Guía de instalación completa
- **AGENTS.md**: Instrucciones de agentes (este archivo)
- **the-shortform-guide.md**: Tips & tricks prácticos
- **docs/**: Documentación arquitectónica detallada
- **examples/**: Casos de uso reales
- **Discord**: https://discord.gg/36yGMHGFbR

---

**ECC 2.2.3** | MIT License | Maintainer: [@affaan-m](https://github.com/affaan-m)
