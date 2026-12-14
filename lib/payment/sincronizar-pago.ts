import { getSupabaseServer } from "@/lib/supabase/server";
import { enviarAlertaPagoAdmin, enviarEmailPedidoPagado } from "@/lib/email/pedido";

export type ResultadoSincronizacionPago = {
  numero: string;
  status: string;
  pagado: boolean;
  emailEnviado: boolean;
};

type PagoMercadoPago = {
  id?: string | number;
  status?: string;
  status_detail?: string;
  external_reference?: string | null;
  transaction_amount?: number | string;
  currency_id?: string;
};

type OpcionesSincronizacion = {
  numeroEsperado?: string;
  tokenConfirmacion?: string;
  /**
   * true en el webhook: si el correo a la tienda falla se lanza error para que
   * Mercado Pago reintente la notificación. false en el retorno del comprador:
   * el pago igual se confirma y el correo se reintenta con el webhook.
   */
  reintentarEmail?: boolean;
};

/** Pago que no corresponde a esta tienda o a este pedido: reintentar no sirve. */
export class PagoNoAplicableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PagoNoAplicableError";
  }
}

/** Estados internos en los que el pedido ya fue cobrado. */
const ESTADOS_PAGADOS = new Set(["pagado", "preparando", "despachado", "entregado"]);
/** Estados de Mercado Pago que deshacen o ponen en disputa un cobro aprobado. */
const ESTADOS_REVERSION = new Set(["refunded", "charged_back", "cancelled", "in_mediation"]);

async function obtenerPago(paymentId: string): Promise<PagoMercadoPago> {
  const token = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!token) throw new Error("Falta MERCADOPAGO_ACCESS_TOKEN en las variables de entorno.");

  const response = await fetch(
    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
    { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
  );
  if (response.status === 404) {
    throw new PagoNoAplicableError(`Mercado Pago no encontró el pago ${paymentId}.`);
  }
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Mercado Pago no pudo consultar el pago (${response.status}): ${detail}`);
  }
  return (await response.json()) as PagoMercadoPago;
}

function pedidoEstaPagado(pedido: { estado?: string | null; pagado_at?: string | null }) {
  return ESTADOS_PAGADOS.has(pedido.estado ?? "") || Boolean(pedido.pagado_at);
}

/**
 * Consulta el pago directamente a Mercado Pago. Nunca confía en el status
 * devuelto por el navegador ni marca pagado por un simple redirect.
 *
 * Reglas:
 * - Solo un pago aprobado, del monto exacto y en CLP, marca el pedido como pagado.
 * - Un pedido pagado nunca vuelve atrás ni cambia su pago registrado.
 * - Un segundo pago aprobado para el mismo pedido se informa como duplicado.
 * - Reembolsos, contracargos y disputas del pago registrado se reflejan en
 *   mercadopago_status y se avisan por correo a la tienda.
 */
export async function sincronizarPagoMercadoPago(
  paymentId: string,
  opciones: OpcionesSincronizacion = {},
  intento = 0,
): Promise<ResultadoSincronizacionPago> {
  const pago = await obtenerPago(paymentId);
  const paymentIdMp = String(pago.id ?? paymentId);
  const status = pago.status || "pending";
  const numeroPedido = pago.external_reference?.trim();
  if (!numeroPedido) throw new PagoNoAplicableError("El pago no incluye external_reference.");
  if (opciones.numeroEsperado && opciones.numeroEsperado !== numeroPedido) {
    throw new PagoNoAplicableError("El pago no corresponde al pedido solicitado.");
  }

  const supabase = getSupabaseServer();
  let consulta = supabase.from("pedidos").select("*").eq("numero_pedido", numeroPedido);
  if (opciones.tokenConfirmacion) consulta = consulta.eq("token_confirmacion", opciones.tokenConfirmacion);
  const { data: pedido, error: pedidoError } = await consulta.maybeSingle();
  if (pedidoError) throw pedidoError;
  if (!pedido) throw new PagoNoAplicableError("No encontramos el pedido asociado a este pago.");

  const ahora = new Date().toISOString();
  const pagoRegistrado = pedido.mercadopago_payment_id ? String(pedido.mercadopago_payment_id) : null;

  // ── Pedido ya cobrado ────────────────────────────────────────────────
  if (pedidoEstaPagado(pedido)) {
    if (pagoRegistrado && pagoRegistrado !== paymentIdMp) {
      // Otro pago distinto para un pedido ya cobrado.
      if (status === "approved") {
        console.error("PAGO DUPLICADO detectado", { numeroPedido, pagoRegistrado, pagoNuevo: paymentIdMp });
        await enviarAlertaPagoAdmin({
          clave: `duplicado/${paymentIdMp}`,
          asunto: "Pago duplicado",
          numeroPedido,
          paymentId: paymentIdMp,
          detalle: `El pedido ya estaba pagado con el pago ${pagoRegistrado}. Este segundo pago aprobado por $${Number(pago.transaction_amount).toLocaleString("es-CL")} debe devolverse desde Mercado Pago.`,
        });
      }
      return { numero: numeroPedido, status: "approved", pagado: true, emailEnviado: Boolean(pedido.email_enviado_at) };
    }

    // Mismo pago registrado: reflejar reembolsos, contracargos o disputas.
    if (ESTADOS_REVERSION.has(status) && pedido.mercadopago_status !== status) {
      const { error } = await supabase.from("pedidos").update({
        mercadopago_payment_id: paymentIdMp,
        mercadopago_status: status,
        mercadopago_status_detail: pago.status_detail || null,
        updated_at: ahora,
      }).eq("id", pedido.id);
      if (error) throw error;
      await enviarAlertaPagoAdmin({
        clave: `${status}/${paymentIdMp}`,
        asunto: status === "refunded" ? "Pago reembolsado"
          : status === "charged_back" ? "Contracargo del pago"
          : status === "in_mediation" ? "Pago en disputa"
          : "Pago cancelado",
        numeroPedido,
        paymentId: paymentIdMp,
        detalle: `Mercado Pago informa el estado "${status}" (${pago.status_detail || "sin detalle"}) para un pedido que estaba pagado. No despaches sin revisarlo.`,
      });
      return { numero: numeroPedido, status, pagado: false, emailEnviado: Boolean(pedido.email_enviado_at) };
    }

    if (status === "approved" && pedido.mercadopago_status !== "approved") {
      // Por ejemplo, una disputa resuelta a favor de la tienda.
      const { error } = await supabase.from("pedidos").update({
        mercadopago_payment_id: paymentIdMp,
        mercadopago_status: "approved",
        mercadopago_status_detail: pago.status_detail || null,
        updated_at: ahora,
      }).eq("id", pedido.id);
      if (error) throw error;
    }

    if (status !== "approved") {
      return { numero: numeroPedido, status, pagado: false, emailEnviado: Boolean(pedido.email_enviado_at) };
    }
    return await asegurarEmail(pedido.id, paymentIdMp, pago, numeroPedido, opciones);
  }

  // ── Pedido aún no cobrado ────────────────────────────────────────────
  const montoPago = Number(pago.transaction_amount);
  const montoPedido = Number(pedido.total);
  if (!Number.isFinite(montoPago) || montoPago !== montoPedido || pago.currency_id !== "CLP") {
    console.error("Monto o moneda del pago no coincide con el pedido", {
      numeroPedido,
      paymentId: paymentIdMp,
      montoPago,
      montoPedido,
      currency: pago.currency_id,
    });
    if (status === "approved") {
      await enviarAlertaPagoAdmin({
        clave: `monto/${paymentIdMp}`,
        asunto: "Pago con monto distinto al pedido",
        numeroPedido,
        paymentId: paymentIdMp,
        detalle: `Mercado Pago aprobó ${montoPago} ${pago.currency_id ?? ""}, pero el pedido es por ${montoPedido} CLP. El pedido NO se marcó como pagado.`,
      });
    }
    throw new PagoNoAplicableError("El monto o la moneda del pago no coincide con el pedido.");
  }

  if (status === "approved") {
    // Actualización condicional: si dos procesos (webhook y retorno) o dos pagos
    // llegan a la vez, solo uno marca el pedido como pagado.
    const { data: marcados, error: updateError } = await supabase.from("pedidos").update({
      mercadopago_payment_id: paymentIdMp,
      mercadopago_status: "approved",
      mercadopago_status_detail: pago.status_detail || null,
      estado: "pagado",
      pagado_at: ahora,
      updated_at: ahora,
    }).eq("id", pedido.id).is("pagado_at", null).select("id");
    if (updateError) throw updateError;

    if (!marcados || marcados.length === 0) {
      // Otro proceso lo marcó primero: repetir una vez con el estado actualizado.
      if (intento >= 1) throw new Error("No se pudo sincronizar el pago por concurrencia.");
      return sincronizarPagoMercadoPago(paymentId, opciones, intento + 1);
    }
    return await asegurarEmail(pedido.id, paymentIdMp, pago, numeroPedido, opciones);
  }

  // Pendiente, en proceso, rechazado o cancelado: solo se registra el intento.
  const { error: updateError } = await supabase.from("pedidos").update({
    mercadopago_payment_id: paymentIdMp,
    mercadopago_status: status,
    mercadopago_status_detail: pago.status_detail || null,
    updated_at: ahora,
  }).eq("id", pedido.id).is("pagado_at", null);
  if (updateError) throw updateError;

  return {
    numero: numeroPedido,
    status,
    pagado: false,
    emailEnviado: Boolean(pedido.email_enviado_at),
  };
}

async function asegurarEmail(
  pedidoId: string,
  paymentIdMp: string,
  pago: PagoMercadoPago,
  numeroPedido: string,
  opciones: OpcionesSincronizacion,
): Promise<ResultadoSincronizacionPago> {
  const supabase = getSupabaseServer();
  const { data: actual, error: fetchError } = await supabase
    .from("pedidos").select("*").eq("id", pedidoId).single();
  if (fetchError || !actual) throw fetchError || new Error("No se pudo recuperar el pedido actualizado.");

  if (actual.email_enviado_at) {
    return { numero: numeroPedido, status: "approved", pagado: true, emailEnviado: true };
  }

  try {
    await enviarEmailPedidoPagado({
      numero_pedido: actual.numero_pedido,
      fecha: new Date(actual.created_at).toLocaleString("es-CL", { timeZone: "America/Santiago" }),
      cliente: {
        nombre: actual.cliente_nombre,
        apellido: actual.cliente_apellido,
        rut: actual.cliente_rut,
        email: actual.cliente_email,
        telefono: actual.cliente_telefono,
        direccion: actual.direccion,
        numero: actual.numero_direccion,
        depto: actual.depto || "",
        comuna: actual.comuna,
        region: actual.region,
      },
      items: actual.items,
      subtotal: Number(actual.subtotal),
      descuento: Number(actual.descuento || 0),
      codigo_descuento: actual.codigo_descuento || null,
      costo_envio: Number(actual.costo_envio),
      total: Number(actual.total),
    }, {
      id: paymentIdMp,
      status: pago.status || "approved",
      status_detail: pago.status_detail,
    });
  } catch (error) {
    console.error("El pago está confirmado, pero falló el correo a la tienda:", error);
    if (opciones.reintentarEmail) throw error;
    return { numero: numeroPedido, status: "approved", pagado: true, emailEnviado: false };
  }

  const { error: emailUpdateError } = await supabase.from("pedidos").update({
    email_enviado_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", pedidoId).is("email_enviado_at", null);
  if (emailUpdateError) console.error("No se pudo registrar email_enviado_at:", emailUpdateError);

  return { numero: numeroPedido, status: "approved", pagado: true, emailEnviado: true };
}
