
import express, { Request, Response } from "express";
import { randomUUID } from "node:crypto"; //Para generar valores aleatorios
import { contarPrimos } from "./calculo";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { medirLatencia, resumenMetricas } from "./metricas";
import { contarPrimosEnPool, estadoPool } from "./pool";
import { aHttp, llamarConReintentos } from "./grpc";

const PORT = Number(process.env.PORT ?? 3000);
const INVENTARIO_URL = process.env.INVENTARIO_URL ?? "http://localhost:3001";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 1000);
const REPORTE_N = Number(process.env.REPORTE_N ?? 8_000_000);

interface Pedido {
    id: string;
    sku: string;
    cantidad: number;
    creadoen: string;
    clave: string;
}

const pedidos: Pedido[] = [];

// Pedidos completados por clave
const pedidosPorClave = new Map<string, Pedido>();

// Claves de pedidos que se están procesando
const clavesEnProceso = new Set<string>();

const app = express();

app.disable("x-powered-by");
app.use(express.json());
app.use(medirLatencia);

// Consulta Salud del Servicio
app.get("/health", (_req: Request, res: Response) => {
    res.json({
        status: "ok",
        servicio: "Pedidos"
    });
});

app.get("/metricas", (_req: Request, res: Response) => {
    res.json({
        ...resumenMetricas(),
        pool: estadoPool()
    });
});

// Comprobar si Pedidos está listo
app.get("/health/ready", async (_req: Request, res: Response) => {
    const inicio = performance.now();

    try {
        const r = await fetch(`${INVENTARIO_URL}/health`, {
            signal: AbortSignal.timeout(1000),
        });

        const ms = Math.round(performance.now() - inicio);

        if (!r.ok) {
            res.status(503).json({
                status: "no-listo",
                inventario: "HTTP " + r.status,
                ms
            });
            return;
        }

        res.status(200).json({
            status: "listo",
            inventario: "ok",
            ms
        });

    } catch (error) {
        const ms = Math.round(performance.now() - inicio);
        const e = error as Error;

        const motivo = e.name === "TimeoutError"
            ? "timeout"
            : "sin conexión";

        res.status(503).json({
            status: "no-listo",
            inventario: motivo,
            ms
        });
    }
});

// Listado de Pedidos
app.get("/pedidos", (_req: Request, res: Response) => {
    res.json(pedidos);
});

// Servicio de Ingreso de Pedidos
app.post("/pedidos", async (req: Request, res: Response) => {

    const { sku, cantidad } = req.body ?? {};

    if (
        typeof sku !== "string" ||
        !sku.trim() ||
        !Number.isInteger(cantidad) ||
        cantidad <= 0 ||
        cantidad > 2147483647
    ) {
        res.status(400).json({
            error: "Solicitud inválida, se requiere sku y cantidad entera positiva"
        });
        return;
    }

    // Obtener la clave enviada por el cliente
    // Si no existe, generar una nueva
    const clave = req.get("Idempotency-Key")?.trim() || randomUUID();

    // Verificar si el pedido todavía se está procesando
    if (clavesEnProceso.has(clave)) {
        console.warn(
            "[pedidos] 409. Clave en proceso: " + clave
        );

        res.status(409).json({
            error: "Pedido en proceso",
            clave
        });
        return;
    }

    // Verificar si el pedido ya fue creado
    const previo = pedidosPorClave.get(clave);

    if (previo) {

        // Misma clave con datos diferentes
        if (
            previo.sku !== sku ||
            previo.cantidad !== cantidad
        ) {
            console.warn(
                "[pedidos] 422. Clave usada con otros datos: " + clave
            );

            res.status(422).json({
                error: "La clave ya fue usada con otros datos",
                clave
            });
            return;
        }

        // Devolver el pedido original
        console.log(
            "[pedidos] Pedido repetido: " + clave
        );

        res.setHeader("Idempotent-Replayed", "true");
        res.status(201).json(previo);
        return;
    }

    // Registrar la clave como una operación en proceso
    clavesEnProceso.add(clave);

    const inicio = performance.now();

    try {

        // Utilizar la misma clave en todos los reintentos
        await llamarConReintentos("Reservar", {
            sku,
            cantidad,
            clave
        });

        const pedido: Pedido = {
            id: randomUUID(),
            sku,
            cantidad,
            creadoen: new Date().toISOString(),
            clave
        };

        // Almacenar el pedido creado
        pedidos.push(pedido);
        pedidosPorClave.set(clave, pedido);

        console.log(
            "[pedidos] 201. Pedido creado. Clave: " + clave
        );

        res.status(201).json(pedido);

    } catch (error) {

        const duracionMs = Math.round(
            performance.now() - inicio
        );

        const { status, cuerpo } = aHttp(error);

        console.error(
            "[pedidos] " +
            cuerpo.error + " " +
            cuerpo.motivo +
            ". Clave: " + clave
        );

        res.status(status).json({
            ...cuerpo,
            duracionMs,
            clave
        });

    } finally {

        // Liberar la clave incluso cuando ocurre un error
        clavesEnProceso.delete(clave);
    }
});

// Funcion Leer Primos
function leerN(req: Request): number {
    const n = Number(req.query.n ?? REPORTE_N);

    return Number.isInteger(n) &&
        n > 0 &&
        n <= 50_000_000
        ? n
        : REPORTE_N;
}

app.get("/reporte/bloqueante", (req: Request, res: Response) => {
    const n = leerN(req);
    const inicio = performance.now();
    const primos = contarPrimos(n);
    const duracionMs = Math.round(performance.now() - inicio);

    res.json({
        modo: "bloqueando",
        n,
        primos,
        duracionMs
    });
});

// Con el hilo del worker
function contarPrimosenWorker(n: number): Promise<number> {
    return new Promise((resolve, reject) => {

        const archivo = path.join(
            __dirname,
            "worker-reporte.js"
        );

        const w = new Worker(archivo, {
            workerData: { n }
        });

        w.once("message", (primos: number) => {
            resolve(primos);
        });

        w.once("error", reject);

        w.once("exit", (codigo) => {
            if (codigo !== 0) {
                reject(
                    new Error(
                        "Worker finalizo con codigo " + codigo
                    )
                );
            }
        });
    });
}

app.get("/reporte/worker", async (req: Request, res: Response) => {

    const n = leerN(req);
    const inicio = performance.now();

    try {
        const primos = await contarPrimosenWorker(n);
        const duracionMs = Math.round(performance.now() - inicio);

        res.json({
            modo: "worker",
            n,
            primos,
            duracionMs
        });

    } catch (error) {
        res.status(500).json({
            error: (error as Error).message
        });
    }
});

// Reporte con pool de trabajadores
app.get("/reporte/pool", async (req: Request, res: Response) => {

    const n = leerN(req);
    const inicio = performance.now();

    try {

        const primos = await contarPrimosEnPool(n);
        const duracionMs = Math.round(performance.now() - inicio);

        res.json({
            modo: "pool",
            n,
            primos,
            duracionMs
        });

    } catch (error) {

        const e = error as Error;

        if (e.name === "PoolLleno") {

            res.setHeader("Retry-After", "1");

            res.status(503).json({
                error: e.message,
                pool: estadoPool()
            });
            return;
        }

        res.status(500).json({
            error: e.message
        });
    }
});

app.listen(PORT, () => {
    console.log(
        `Servicio de pedidos escuchando en el puerto ${PORT} + Inventario en ${INVENTARIO_URL} + Timeout de ${TIMEOUT_MS} ms`
    );
});
