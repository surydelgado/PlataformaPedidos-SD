
import path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

const GRPC_PORT = Number(process.env.GRPC_PORT ?? 50051);

const definicion = protoLoader.loadSync(
    path.join(__dirname, "../proto/inventario.proto"),
    {
        keepCase: true,
        defaults: true,
    }
);

const paquete = grpc.loadPackageDefinition(definicion) as any;

interface SolicitudStock {
    sku: string;
}

interface Stock {
    sku: string;
    disponible: number;
}

interface SolicitudReserva {
    sku: string;
    cantidad: number;
    clave: string;
}

interface Reserva {
    sku: string;
    reservado: number;
    restante: number;
}

const esperar = (ms: number) =>
    new Promise<void>((r) => setTimeout(r, ms));

// Variables para emular demoras
export const caos = { lentas: 0 };

// Reservas realizadas por clave
const reservasHechas = new Map<string, Reserva>();

export function iniciarGrpc(
    stock: Map<string, number>,
    retardoMs: number
) {
    async function consultarStock(
        call: grpc.ServerUnaryCall<SolicitudStock, Stock>,
        callback: grpc.sendUnaryData<Stock>
    ) {
        if (retardoMs > 0) await esperar(retardoMs);

        const sku = call.request.sku;
        const disponible = stock.get(sku);

        if (disponible === undefined) {
            callback({
                code: grpc.status.NOT_FOUND,
                details: "SKU no encontrado: " + sku
            });
            return;
        }

        callback(null, { sku, disponible });
    }

    async function reservar(
        call: grpc.ServerUnaryCall<SolicitudReserva, Reserva>,
        callback: grpc.sendUnaryData<Reserva>
    ) {
        let demora = retardoMs;

        if (caos.lentas > 0) {
            caos.lentas--;
            demora = 3000;
            console.log("[caos] esta reserva tarda 3 s");
        }

        if (demora > 0) await esperar(demora);

        const { sku, cantidad, clave } = call.request;

        const previa = clave
            ? reservasHechas.get(clave)
            : undefined;

        // Comprobar si la clave ya fue utilizada
        if (previa) {

            // Misma clave con otros datos
            if (
                previa.sku !== sku ||
                previa.reservado !== cantidad
            ) {
                console.warn(
                    "[inventario] ALREADY_EXISTS. Clave: " + clave
                );

                callback({
                    code: grpc.status.ALREADY_EXISTS,
                    details: "La clave ya fue usada con otros datos"
                });
                return;
            }

            // Misma clave y mismos datos
            console.log(
                "Clave repetida: " + clave +
                ". Se devuelve la reserva original"
            );

            callback(null, previa);
            return;
        }

        if (!Number.isInteger(cantidad) || cantidad <= 0) {
            callback({
                code: grpc.status.INVALID_ARGUMENT,
                details: "La cantidad debe ser un entero mayor que 0"
            });
            return;
        }

        const disponible = stock.get(sku);

        if (disponible === undefined) {
            callback({
                code: grpc.status.NOT_FOUND,
                details: "SKU no encontrado: " + sku
            });
            return;
        }

        if (disponible < cantidad) {
            callback({
                code: grpc.status.FAILED_PRECONDITION,
                details: "Stock insuficiente"
            });
            return;
        }

        const restante = disponible - cantidad;

        stock.set(sku, restante);

        const reserva: Reserva = {
            sku,
            reservado: cantidad,
            restante
        };

        if (clave) {
            reservasHechas.set(clave, reserva);
        }

        console.log(
            "Reserva de " + cantidad +
            " de " + sku +
            ". Quedan " + reserva.restante +
            ". Clave: " + clave
        );

        callback(null, reserva);
    }

    const servidor = new grpc.Server();

    servidor.addService(
        paquete.inventario.Inventario.service,
        {
            ConsultarStock: consultarStock,
            Reservar: reservar,
        }
    );

    servidor.bindAsync(
        `0.0.0.0:${GRPC_PORT}`,
        grpc.ServerCredentials.createInsecure(),
        (err) => {
            if (err) throw err;

            console.log(
                "gRPC de inventario escuchando en el puerto: " +
                GRPC_PORT
            );
        }
    );
}
