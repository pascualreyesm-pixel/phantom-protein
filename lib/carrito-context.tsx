"use client";

import { createContext, useContext, useEffect, useReducer, useState, ReactNode } from "react";
import { productos, Producto } from "./productos";

type ItemGuardado = { id: string; cantidad: number };

/** Mismo límite que valida el servidor en /api/pedido. */
export const MAX_CANTIDAD_POR_PRODUCTO = 20;

function limitarCantidad(cantidad: number) {
  if (!Number.isFinite(cantidad)) return 1;
  return Math.min(MAX_CANTIDAD_POR_PRODUCTO, Math.max(1, Math.floor(cantidad)));
}

/** Limpia lo guardado en el navegador: ids válidos, cantidades enteras 1–20 y sin repetidos. */
function sanearItems(valor: unknown): ItemGuardado[] {
  if (!Array.isArray(valor)) return [];
  const porId = new Map<string, number>();
  for (const item of valor) {
    const id = typeof item?.id === "string" ? item.id : "";
    const cantidad = Number(item?.cantidad);
    if (!id || !productos.some((p) => p.id === id) || !Number.isFinite(cantidad) || cantidad < 1) continue;
    porId.set(id, limitarCantidad((porId.get(id) ?? 0) + cantidad));
  }
  return Array.from(porId, ([id, cantidad]) => ({ id, cantidad }));
}

type Estado = { items: ItemGuardado[] };

type Accion =
  | { type: "AGREGAR"; id: string; cantidad: number }
  | { type: "QUITAR"; id: string }
  | { type: "ACTUALIZAR_CANTIDAD"; id: string; cantidad: number }
  | { type: "VACIAR" }
  | { type: "CARGAR"; items: ItemGuardado[] };

function reducer(estado: Estado, accion: Accion): Estado {
  switch (accion.type) {
    case "AGREGAR": {
      const existente = estado.items.find((i) => i.id === accion.id);
      if (existente) {
        return {
          items: estado.items.map((i) =>
            i.id === accion.id ? { ...i, cantidad: limitarCantidad(i.cantidad + accion.cantidad) } : i
          ),
        };
      }
      return { items: [...estado.items, { id: accion.id, cantidad: limitarCantidad(accion.cantidad) }] };
    }
    case "QUITAR":
      return { items: estado.items.filter((i) => i.id !== accion.id) };
    case "ACTUALIZAR_CANTIDAD":
      return {
        items: estado.items.map((i) =>
          i.id === accion.id ? { ...i, cantidad: limitarCantidad(accion.cantidad) } : i
        ),
      };
    case "VACIAR":
      return { items: [] };
    case "CARGAR":
      return { items: accion.items };
    default:
      return estado;
  }
}

export type ItemCarrito = {
  id: string;
  nombre: string;
  precio: number;
  imagen: string;
  cantidad: number;
};

type CarritoContextType = {
  items: ItemCarrito[];
  agregar: (producto: Producto, cantidad?: number) => void;
  quitar: (id: string) => void;
  actualizarCantidad: (id: string, cantidad: number) => void;
  vaciar: () => void;
  subtotal: number;
  cantidadTotal: number;
};

const CarritoContext = createContext<CarritoContextType | null>(null);

export function CarritoProvider({ children }: { children: ReactNode }) {
  const [estado, dispatch] = useReducer(reducer, { items: [] });
  // Evita guardar el carrito vacío inicial encima del guardado antes de leerlo.
  const [cargado, setCargado] = useState(false);

  useEffect(() => {
    try {
      const guardado = localStorage.getItem("phantom-carrito");
      if (guardado) {
        // Solo nos importa id + cantidad, aunque el carrito viejo
        // guardado en el navegador traiga campos antiguos de más.
        dispatch({ type: "CARGAR", items: sanearItems(JSON.parse(guardado)) });
      }
    } catch {
      // ignorar carrito corrupto o localStorage no disponible
    }
    setCargado(true);
  }, []);

  useEffect(() => {
    if (!cargado) return;
    try {
      localStorage.setItem("phantom-carrito", JSON.stringify(estado.items));
    } catch {
      // modo privado o almacenamiento lleno: el carrito sigue funcionando en memoria
    }
  }, [estado.items, cargado]);

  // El precio, nombre e imagen SIEMPRE se leen del catálogo actual
  // (lib/productos.ts) — nunca quedan congelados en el carrito.
  const items: ItemCarrito[] = estado.items
    .map((item) => {
      const producto = productos.find((p) => p.id === item.id);
      if (!producto) return null;
      return {
        id: producto.id,
        nombre: producto.nombre,
        precio: producto.precio,
        imagen: producto.imagen,
        cantidad: item.cantidad,
      };
    })
    .filter((i): i is ItemCarrito => i !== null);

  const subtotal = items.reduce((acc, i) => acc + i.precio * i.cantidad, 0);
  const cantidadTotal = items.reduce((acc, i) => acc + i.cantidad, 0);

  return (
    <CarritoContext.Provider
      value={{
        items,
        agregar: (producto, cantidad = 1) =>
          dispatch({ type: "AGREGAR", id: producto.id, cantidad }),
        quitar: (id) => dispatch({ type: "QUITAR", id }),
        actualizarCantidad: (id, cantidad) =>
          dispatch({ type: "ACTUALIZAR_CANTIDAD", id, cantidad }),
        vaciar: () => dispatch({ type: "VACIAR" }),
        subtotal,
        cantidadTotal,
      }}
    >
      {children}
    </CarritoContext.Provider>
  );
}

export function useCarrito() {
  const ctx = useContext(CarritoContext);
  if (!ctx) throw new Error("useCarrito debe usarse dentro de CarritoProvider");
  return ctx;
}
